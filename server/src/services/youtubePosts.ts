import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { sql } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../util/errors.js';
import { onlyGiven } from '../util/patch.js';
import { inWs, requireWs } from '../context.js';
import { RetryLater, enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import { MediaProblem, mediaUrlsForPublish, resolvePostMedia } from './postMedia.js';
import { MB, downloadToFile, sniffMime } from './mediaPrep.js';
import { YouTubeChannelRow, callYouTube, getChannel, withYouTube } from './youtube.js';
import { YouTubeClient, YouTubeError, explainYouTubeError } from '../youtubeApi.js';

/**
 * YouTube uploads. igauto uploads the video as soon as the media is ready (resumable upload, 32 MB chunks, resumed after a
 * network break) and lets YouTube publish it at the chosen time (status.publishAt on a private video), like scheduling in
 * YouTube Studio. Posts for "now" are uploaded with the chosen visibility. Thumbnail, playlist and first comment follow.
 */

export const YT_POST_STATUSES = ['scheduled', 'uploading', 'waiting', 'published', 'failed', 'cancelled'] as const;
export const PRIVACIES = ['public', 'unlisted', 'private'] as const;
export const YT_COMMENT_MAX = 10_000;
const CHUNK = Number(process.env.YOUTUBE_UPLOAD_CHUNK_BYTES ?? 32 * MB); // a multiple of 256 KiB, as YouTube requires for chunks
/** Later than this from now = scheduled on YouTube (publishAt); sooner = posted right away */
const SCHEDULE_MIN_MS = 3 * 60_000;

export const youtubePostInput = z.object({
  channel_id: z.string().uuid(),
  format: z.enum(['short', 'video', 'auto']).default('auto'),
  media_urls: z.array(z.string().min(1).max(2000)).max(1).default([]),
  media_ids: z.array(z.string().uuid()).max(1).default([]),
  thumbnail: z.string().max(2000).optional(), // media id or URL (JPG/PNG)
  title: z.string().trim().min(1).max(100),
  description: z.string().max(5000).default(''),
  tags: z.array(z.string().trim().min(1).max(100)).max(60).default([]),
  category_id: z.string().regex(/^\d{1,3}$/).default('22'),
  default_language: z.string().regex(/^[a-zA-Z]{2,3}(-[A-Za-z0-9]{2,8})?$/).optional(),
  privacy: z.enum(PRIVACIES).default('public'),
  made_for_kids: z.boolean(),
  is_ai_generated: z.boolean().default(false),
  paid_promotion: z.boolean().default(false),
  embeddable: z.boolean().default(true),
  license: z.enum(['youtube', 'creativeCommon']).default('youtube'),
  public_stats: z.boolean().default(true),
  notify_subscribers: z.boolean().default(true),
  playlist_id: z.string().regex(/^[A-Za-z0-9_-]{10,64}$/).optional(),
  scheduled_at: z.string().datetime({ offset: true }).optional(),
  first_comment: z.string().max(YT_COMMENT_MAX).optional(),
  source: z.enum(['manual', 'mcp']).default('manual'),
});

export interface YouTubePostRow {
  id: string;
  workspace_id: string;
  channel_id: string;
  format: string;
  media_urls: string[];
  media_ids: (string | null)[] | null;
  thumbnail_url: string | null;
  thumbnail_media_id: string | null;
  title: string;
  description: string;
  tags: string[];
  category_id: string;
  default_language: string | null;
  privacy: string;
  made_for_kids: boolean;
  is_ai_generated: boolean;
  paid_promotion: boolean;
  embeddable: boolean;
  license: string;
  public_stats: boolean;
  notify_subscribers: boolean;
  playlist_id: string | null;
  scheduled_at: Date;
  status: string;
  source: string;
  video_id: string | null;
  video_url: string | null;
  upload_url: string | null;
  upload_bytes: string | null;
  upload_total: string | null;
  youtube_status: any;
  thumbnail_status: string | null;
  thumbnail_error: string | null;
  playlist_status: string | null;
  playlist_error: string | null;
  error: string | null;
  attempts: number;
  uploaded_at: Date | null;
  published_at: Date | null;
  first_comment: string | null;
  first_comment_status: string | null;
  first_comment_id: string | null;
  first_comment_error: string | null;
  first_comment_at: Date | null;
  first_comment_attempts: number;
  created_at: Date;
  updated_at: Date;
}

// ---------------------------------------------------------------- rules

function checkText(i: { title: string; description: string; tags: string[] }) {
  if (/[<>]/.test(i.title)) throw new HttpError(400, 'YouTube titles can not contain < or >');
  if (/[<>]/.test(i.description)) throw new HttpError(400, 'YouTube descriptions can not contain < or >');
  if (Buffer.byteLength(i.description, 'utf8') > 5000) throw new HttpError(400, 'YouTube descriptions can be up to 5,000 bytes');
  // YouTube counts tags with commas between them, and a tag with a space as if it had quotes around it
  const tagChars = i.tags.reduce((n, t) => n + t.length + (/\s/.test(t) ? 2 : 0), 0) + Math.max(0, i.tags.length - 1);
  if (tagChars > 500) throw new HttpError(400, `Tags add up to ${tagChars} characters; YouTube allows 500 in total`);
  if (i.tags.some((t) => /[<>,]/.test(t))) throw new HttpError(400, 'Tags can not contain < > or commas');
}

function cleanComment(text: unknown): string | null {
  if (text == null) return null;
  const t = String(text).trim();
  if (!t) return null;
  if (t.length > YT_COMMENT_MAX) throw new HttpError(400, `YouTube comments can be up to ${YT_COMMENT_MAX} characters`);
  return t;
}

const videoUrl = (id: string, format: string) => (format === 'short' ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`);

/** Plain words about what will happen with this post */
function notesFor(row: YouTubePostRow, media?: { probe?: any }) {
  const notes: string[] = [];
  const when = new Date(row.scheduled_at).getTime();
  if (row.status === 'scheduled' && when > Date.now() + SCHEDULE_MIN_MS) {
    notes.push('igauto uploads the video now as private and YouTube makes it public at the scheduled time (like scheduling in YouTube Studio). A scheduled video always goes public.');
  }
  const p = media?.probe;
  if (row.format === 'short' && p) {
    if (p.duration_s && p.duration_s > 180) notes.push(`The video is ${Math.round(p.duration_s)} s long; YouTube only treats videos up to 3 minutes as Shorts.`);
    if (p.width && p.height && p.width > p.height) notes.push('The video is landscape; YouTube treats square or vertical videos as Shorts.');
  }
  if (row.first_comment) notes.push("The first comment is posted by the channel when the video goes live. YouTube's API can not pin it: pin it in YouTube Studio.");
  return notes;
}

// ---------------------------------------------------------------- CRUD

export async function listYouTubePosts(opts: { channelId?: string; status?: string; from?: string; to?: string; limit?: number } = {}) {
  return sql<(YouTubePostRow & { channel_title: string })[]>`
    SELECT p.*, c.title AS channel_title FROM youtube_posts p JOIN youtube_channels c ON c.id = p.channel_id
    WHERE ${inWs('p.workspace_id')}
      AND (${opts.channelId ?? null}::uuid IS NULL OR p.channel_id = ${opts.channelId ?? null}::uuid)
      AND (${opts.status ?? null}::text IS NULL OR p.status = ${opts.status ?? null})
      AND (${opts.from ?? null}::timestamptz IS NULL OR p.scheduled_at >= ${opts.from ?? null}::timestamptz)
      AND (${opts.to ?? null}::timestamptz IS NULL OR p.scheduled_at < ${opts.to ?? null}::timestamptz)
    ORDER BY p.scheduled_at DESC LIMIT ${Math.min(Math.max(opts.limit ?? 200, 1), 500)}`;
}

export async function getYouTubePost(id: string): Promise<YouTubePostRow> {
  const [r] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'YouTube post not found');
  return r;
}

async function queueUpload(id: string, delayMs = 0) {
  await enqueue('youtube.post.upload', { postId: id }, { delayMs, maxAttempts: 8, dedupeKey: `youtube.post.upload:${id}` });
}

export async function createYouTubePost(raw: unknown) {
  const p = youtubePostInput.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid YouTube post', p.error.issues.slice(0, 10));
  const i = p.data;
  const ch = await getChannel(i.channel_id);
  if (ch.status === 'token_expired') throw new HttpError(400, `The login of "${ch.title}" expired. Reconnect it on the YouTube page first.`);
  checkText(i);
  const refs = [...i.media_urls, ...i.media_ids].map((r) => r.trim()).filter(Boolean);
  if (refs.length !== 1) throw new HttpError(400, 'Give exactly one video: media_ids from an upload, or media_urls (igauto media link, Google Drive or Dropbox share link)');
  const media = await resolvePostMedia(refs, 'youtube_video');
  let thumb: { urls: string[]; ids: (string | null)[] | null } | null = null;
  if (i.thumbnail?.trim()) thumb = await resolvePostMedia([i.thumbnail.trim()], 'youtube_thumbnail');
  const firstComment = cleanComment(i.first_comment);
  if (firstComment && i.privacy === 'private' && !i.scheduled_at) throw new HttpError(400, 'A private video can not get a public first comment. Choose public or unlisted, or leave the comment out.');
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date();
  if (when.getTime() > Date.now() + 365 * 86400_000) throw new HttpError(400, 'Videos can be scheduled up to one year ahead');
  const scheduledLater = when.getTime() > Date.now() + SCHEDULE_MIN_MS;
  const [row] = await sql<YouTubePostRow[]>`
    INSERT INTO youtube_posts (workspace_id, channel_id, format, media_urls, media_ids, thumbnail_url, thumbnail_media_id, title, description, tags,
      category_id, default_language, privacy, made_for_kids, is_ai_generated, paid_promotion, embeddable, license, public_stats, notify_subscribers,
      playlist_id, scheduled_at, source, first_comment, thumbnail_status, playlist_status)
    VALUES (${requireWs()}, ${ch.id}, ${i.format}, ${media.urls}, ${media.ids as any}, ${thumb?.urls[0] ?? null}, ${(thumb?.ids?.[0] as string) ?? null},
      ${i.title}, ${i.description}, ${i.tags}, ${i.category_id}, ${i.default_language ?? null}, ${scheduledLater ? 'public' : i.privacy}, ${i.made_for_kids},
      ${i.is_ai_generated}, ${i.paid_promotion}, ${i.embeddable}, ${i.license}, ${i.public_stats}, ${i.notify_subscribers}, ${i.playlist_id ?? null},
      ${when}, ${i.source}, ${firstComment}, ${thumb ? 'pending' : null}, ${i.playlist_id ? 'pending' : null})
    RETURNING *`;
  await queueUpload(row!.id);
  const probe = media.ids?.[0] ? (await sql`SELECT probe FROM media_files WHERE id = ${media.ids[0]}`)[0] : null;
  return { ...row!, notes: notesFor(row!, probe as any) };
}

/** The resource sent to YouTube (insert or update) */
function resource(post: YouTubePostRow, opts: { publishAt: Date | null; id?: string }) {
  const snippet: any = { title: post.title, description: post.description, categoryId: post.category_id };
  if (post.tags.length) snippet.tags = post.tags;
  if (post.default_language) snippet.defaultLanguage = post.default_language;
  const status: any = {
    privacyStatus: opts.publishAt ? 'private' : post.privacy,
    selfDeclaredMadeForKids: post.made_for_kids,
    containsSyntheticMedia: post.is_ai_generated,
    embeddable: post.embeddable,
    license: post.license,
    publicStatsViewable: post.public_stats,
  };
  if (opts.publishAt) status.publishAt = opts.publishAt.toISOString();
  return { ...(opts.id ? { id: opts.id } : {}), snippet, status, paidProductPlacementDetails: { hasPaidProductPlacement: post.paid_promotion } };
}

/** Push changed details of an uploaded video to YouTube (50 quota units) */
async function pushUpdate(post: YouTubePostRow, ch: YouTubeChannelRow, publishAt: Date | null) {
  const res = resource(post, { publishAt, id: post.video_id! });
  try {
    await callYouTube(ch, (c) => c.updateVideo('snippet,status,paidProductPlacementDetails', res));
  } catch (err) {
    if (err instanceof HttpError && /paidProductPlacement|part/i.test(err.message)) {
      const { paidProductPlacementDetails: _p, ...rest } = res as any;
      await callYouTube(ch, (c) => c.updateVideo('snippet,status', rest));
    } else throw err;
  }
}

export async function updateYouTubePost(id: string, raw: unknown) {
  const post = await getYouTubePost(id);
  if (!['scheduled', 'waiting', 'published'].includes(post.status)) throw new HttpError(409, `This post can not be changed now (it is ${post.status})`);
  const p = youtubePostInput.partial().omit({ channel_id: true, media_urls: true, media_ids: true, source: true, thumbnail: true, playlist_id: true, format: true }).safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid change', p.error.issues.slice(0, 10));
  const i = onlyGiven(p.data, raw);
  if (post.status === 'published' && (i.scheduled_at || i.privacy || i.notify_subscribers !== undefined)) {
    throw new HttpError(409, 'This video is already live. Change its visibility in YouTube Studio; igauto can still change the title, description, tags and labels.');
  }
  const merged: YouTubePostRow = {
    ...post,
    title: i.title ?? post.title,
    description: i.description ?? post.description,
    tags: i.tags ?? post.tags,
    category_id: i.category_id ?? post.category_id,
    default_language: i.default_language ?? post.default_language,
    privacy: i.privacy ?? post.privacy,
    made_for_kids: i.made_for_kids ?? post.made_for_kids,
    is_ai_generated: i.is_ai_generated ?? post.is_ai_generated,
    paid_promotion: i.paid_promotion ?? post.paid_promotion,
    embeddable: i.embeddable ?? post.embeddable,
    license: i.license ?? post.license,
    public_stats: i.public_stats ?? post.public_stats,
    notify_subscribers: i.notify_subscribers ?? post.notify_subscribers,
    scheduled_at: i.scheduled_at ? new Date(i.scheduled_at) : post.scheduled_at,
  };
  checkText(merged);
  const firstComment = i.first_comment !== undefined ? cleanComment(i.first_comment) : post.first_comment;
  if (post.status === 'waiting' && i.scheduled_at) {
    if (new Date(i.scheduled_at).getTime() < Date.now() + SCHEDULE_MIN_MS) throw new HttpError(400, 'Pick a time at least 3 minutes from now, or publish it in YouTube Studio');
    merged.privacy = 'public';
  }
  if (post.status === 'scheduled' && i.scheduled_at && new Date(i.scheduled_at).getTime() > Date.now() + SCHEDULE_MIN_MS) merged.privacy = 'public';
  if (post.status !== 'scheduled' && post.video_id) {
    const ch = await getChannel(post.channel_id);
    await pushUpdate(merged, ch, post.status === 'waiting' ? new Date(merged.scheduled_at) : null);
  }
  const [row] = await sql<YouTubePostRow[]>`
    UPDATE youtube_posts SET title = ${merged.title}, description = ${merged.description}, tags = ${merged.tags}, category_id = ${merged.category_id},
      default_language = ${merged.default_language}, privacy = ${merged.privacy}, made_for_kids = ${merged.made_for_kids},
      is_ai_generated = ${merged.is_ai_generated}, paid_promotion = ${merged.paid_promotion}, embeddable = ${merged.embeddable}, license = ${merged.license},
      public_stats = ${merged.public_stats}, notify_subscribers = ${merged.notify_subscribers}, scheduled_at = ${merged.scheduled_at},
      first_comment = ${firstComment},
      first_comment_status = CASE WHEN first_comment_status = 'posted' THEN first_comment_status WHEN ${firstComment}::text IS NULL THEN NULL ELSE first_comment_status END,
      updated_at = now()
    WHERE id = ${id} AND status = ${post.status} RETURNING *`;
  if (!row) throw new HttpError(409, 'The post changed meanwhile (upload started?). Try again.');
  if (post.status === 'waiting' && i.scheduled_at) await queueWentLive(row);
  return { ...row, notes: notesFor(row) };
}

export async function cancelYouTubePost(id: string) {
  const post = await getYouTubePost(id);
  if (post.status === 'uploading') throw new HttpError(409, 'The video is uploading right now. Cancel it once the upload finished (it will then stay private on YouTube).');
  if (post.status === 'scheduled') {
    const [row] = await sql<YouTubePostRow[]>`UPDATE youtube_posts SET status = 'cancelled', updated_at = now() WHERE id = ${id} AND status = 'scheduled' RETURNING *`;
    if (!row) throw new HttpError(409, 'The upload started meanwhile. Try again in a moment.');
    await sql`DELETE FROM jobs WHERE dedupe_key = ${`youtube.post.upload:${id}`} AND status = 'pending'`;
    return row;
  }
  if (post.status === 'waiting') {
    // take the schedule off: the video stays on the channel as private
    const ch = await getChannel(post.channel_id);
    await pushUpdate({ ...post, privacy: 'private' }, ch, null);
    const [row] = await sql<YouTubePostRow[]>`UPDATE youtube_posts SET status = 'cancelled', privacy = 'private', updated_at = now() WHERE id = ${id} RETURNING *`;
    await sql`DELETE FROM jobs WHERE dedupe_key IN (${`youtube.post.live:${id}`}, ${`youtube.first_comment:${id}`}) AND status = 'pending'`;
    return { ...row, note: 'The schedule was removed. The video stays on your channel as private; delete it in YouTube Studio or with "Delete from YouTube" if you do not need it.' };
  }
  throw new HttpError(409, `Only scheduled posts can be cancelled (this one is ${post.status})`);
}

export async function retryYouTubePost(id: string, when?: string) {
  const post = await getYouTubePost(id);
  if (post.status !== 'failed' && post.status !== 'cancelled') throw new HttpError(409, 'Only failed or cancelled posts can be tried again');
  if (post.video_id && post.status === 'cancelled') throw new HttpError(409, 'This video is already on YouTube as private. Publish it in YouTube Studio, or delete it there and post again.');
  const at = when ? new Date(when) : post.scheduled_at && new Date(post.scheduled_at).getTime() > Date.now() + SCHEDULE_MIN_MS ? new Date(post.scheduled_at) : new Date();
  const keepSession = !post.video_id && !!post.upload_url; // an upload that broke off continues where it stopped
  const [row] = await sql<YouTubePostRow[]>`
    UPDATE youtube_posts SET status = 'scheduled', error = NULL, attempts = 0, scheduled_at = ${at},
      video_id = NULL, video_url = NULL, youtube_status = NULL, uploaded_at = NULL,
      upload_url = ${keepSession ? post.upload_url : null}, upload_bytes = ${keepSession ? post.upload_bytes : null},
      thumbnail_status = CASE WHEN thumbnail_url IS NULL THEN NULL ELSE 'pending' END, thumbnail_error = NULL,
      playlist_status = CASE WHEN playlist_id IS NULL THEN NULL ELSE 'pending' END, playlist_error = NULL,
      first_comment_status = NULL, first_comment_error = NULL, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  await queueUpload(id);
  return { ...row!, notes: notesFor(row!) };
}

export async function deleteYouTubePost(id: string, opts: { fromYouTube?: boolean } = {}) {
  const post = await getYouTubePost(id);
  if (post.status === 'uploading') throw new HttpError(409, 'The video is uploading right now');
  if (opts.fromYouTube && post.video_id) {
    const ch = await getChannel(post.channel_id);
    await callYouTube(ch, (c) => c.deleteVideo(post.video_id!));
    await sql`DELETE FROM youtube_videos WHERE channel_id = ${ch.id} AND video_id = ${post.video_id}`;
  }
  await sql`DELETE FROM youtube_posts WHERE id = ${id}`;
  await sql`DELETE FROM jobs WHERE dedupe_key LIKE ${`youtube.%${id}`} AND status = 'pending'`;
  return {
    ok: true,
    note: post.video_id && !opts.fromYouTube ? 'Removed from igauto only. The video stays on YouTube; delete it in YouTube Studio (or use delete from YouTube).' : undefined,
  };
}

// ---------------------------------------------------------------- upload

async function fail(post: YouTubePostRow, ch: YouTubeChannelRow | null, message: string) {
  await sql`UPDATE youtube_posts SET status = 'failed', error = ${message.slice(0, 1000)}, updated_at = now() WHERE id = ${post.id}`;
  await emit({ type: 'youtube.post_failed', workspaceId: post.workspace_id, data: { post_id: post.id, channel: ch?.title ?? null, error: message } });
}

/** The file to send: igauto's own copy, or a download of an outside link (deleted afterwards) */
async function localFile(url: string): Promise<{ file: string; temp: boolean }> {
  const prefix = `${config.publicUrl}/media/`;
  if (url.startsWith(prefix)) {
    const name = path.basename(url.slice(prefix.length).split('?')[0]!);
    const file = path.join(config.uploadDir, name);
    if (name && existsSync(file)) return { file, temp: false };
  }
  const dir = path.join(config.uploadDir, '.tmp');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `yt-${crypto.randomUUID()}`);
  try {
    await downloadToFile(url, file, config.youtubeMaxVideoMb * MB, 60 * 60_000);
  } catch (err) {
    await fs.rm(file, { force: true });
    throw new MediaProblem(`Could not download the video: ${(err as Error).message}`);
  }
  return { file, temp: true };
}

async function mimeOf(file: string): Promise<string> {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(64);
    await fh.read(buf, 0, 64, 0);
    return sniffMime(buf) ?? 'video/*';
  } finally {
    await fh.close();
  }
}

/** A break after YouTube got the whole file can leave us without the video id: look for it among the latest uploads */
async function findUploaded(post: YouTubePostRow, ch: YouTubeChannelRow, cl: YouTubeClient): Promise<string | null> {
  if (!ch.uploads_playlist_id) return null;
  const r: any = await cl.playlistItems(ch.uploads_playlist_id, undefined, 10);
  const hit = (r.items ?? []).find(
    (it: any) => it.snippet?.title === post.title && new Date(it.snippet?.publishedAt ?? 0).getTime() >= new Date(post.created_at).getTime() - 60_000,
  );
  return hit?.contentDetails?.videoId ?? null;
}

export async function uploadYouTubePost(postId: string) {
  const [post] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${postId}`;
  if (!post || !['scheduled', 'uploading'].includes(post.status)) return;
  const [ch] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${post.channel_id}`;
  if (!ch) return fail(post, null, 'The YouTube channel was removed');
  if (ch.status === 'token_expired') return fail(post, ch, `The login of "${ch.title}" expired. Reconnect the channel on the YouTube page, then press Retry.`);

  let url: string;
  try {
    const r = await mediaUrlsForPublish({ ...post, post_type: 'youtube_video' });
    url = r.urls[0]!;
    if (r.changed) await sql`UPDATE youtube_posts SET media_urls = ${r.urls} WHERE id = ${post.id}`;
  } catch (err) {
    if (err instanceof RetryLater) throw err;
    return fail(post, ch, (err as Error).message);
  }

  // Claim it, so a second worker never uploads twice
  const [claimed] = await sql`
    UPDATE youtube_posts SET status = 'uploading', attempts = attempts + 1, updated_at = now()
    WHERE id = ${post.id} AND (status = 'scheduled' OR (status = 'uploading' AND updated_at < now() - interval '30 minutes')) RETURNING id`;
  if (!claimed) return;

  let src: { file: string; temp: boolean } | null = null;
  try {
    src = await localFile(url);
    const total = (await fs.stat(src.file)).size;
    if (total > config.youtubeMaxVideoMb * MB) throw new MediaProblem(`The video is ${(total / MB).toFixed(0)} MB; igauto uploads up to ${config.youtubeMaxVideoMb} MB`);
    const mime = await mimeOf(src.file);
    const when = new Date(post.scheduled_at);
    const publishAt = when.getTime() > Date.now() + SCHEDULE_MIN_MS ? when : null;

    const video: any = await withYouTube(ch, async (cl) => {
      // an earlier try may have finished already
      if (post.attempts > 0 && !post.upload_url) {
        const found = await findUploaded(post, ch, cl).catch(() => null);
        if (found) return { id: found, adopted: true };
      }
      let session = post.upload_url;
      let next = 0;
      if (session) {
        try {
          const s = await cl.uploadStatus(session, total);
          if (s.done) return s.done;
          next = s.next ?? 0;
        } catch (err) {
          if (!(err instanceof YouTubeError) || ![400, 404, 410].includes(err.status)) throw err;
          session = null; // the session ended: start a new one
        }
      }
      if (!session) {
        const res = resource(post, { publishAt });
        try {
          session = await cl.startUpload(res, { size: total, mime, notifySubscribers: post.notify_subscribers, parts: 'snippet,status,paidProductPlacementDetails' });
        } catch (err) {
          if (!(err instanceof YouTubeError) || err.status !== 400 || !/paidProductPlacement|part/i.test(err.message)) throw err;
          const { paidProductPlacementDetails: _p, ...rest } = res as any;
          session = await cl.startUpload(rest, { size: total, mime, notifySubscribers: post.notify_subscribers, parts: 'snippet,status' });
        }
        next = 0;
        await sql`UPDATE youtube_posts SET upload_url = ${session}, upload_bytes = 0, upload_total = ${total}, updated_at = now() WHERE id = ${post.id}`;
      }
      while (true) {
        const end = Math.min(next + CHUNK, total) - 1;
        const r = await cl.uploadChunk(session!, src!.file, next, end, total, mime);
        if (r.done) return r.done;
        next = r.next ?? end + 1;
        await sql`UPDATE youtube_posts SET upload_bytes = ${next}, updated_at = now() WHERE id = ${post.id}`;
      }
    });
    const videoId = String(video?.id ?? '');
    if (!videoId) throw new YouTubeError('YouTube did not return the video id', 200, null, video);
    const status = publishAt ? 'waiting' : 'published';
    const [row] = await sql<YouTubePostRow[]>`
      UPDATE youtube_posts SET status = ${status}, video_id = ${videoId}, video_url = ${videoUrl(videoId, post.format)},
        upload_url = NULL, upload_bytes = upload_total, uploaded_at = now(), published_at = ${publishAt ? null : new Date()},
        youtube_status = ${sql.json({ uploadStatus: video?.status?.uploadStatus ?? 'uploaded', privacyStatus: video?.status?.privacyStatus ?? (publishAt ? 'private' : post.privacy), publishAt: publishAt?.toISOString() ?? null })},
        first_comment_status = CASE WHEN first_comment IS NOT NULL AND first_comment_status IS NULL THEN 'pending' ELSE first_comment_status END,
        error = NULL, updated_at = now()
      WHERE id = ${post.id} RETURNING *`;
    await emit({ type: publishAt ? 'youtube.video_uploaded' : 'youtube.post_published', workspaceId: post.workspace_id, data: { post_id: post.id, channel: ch.title, video_id: videoId, url: row!.video_url, publish_at: publishAt } });
    if (row!.thumbnail_status === 'pending') await enqueue('youtube.post.thumbnail', { postId: post.id }, { delayMs: 30_000, maxAttempts: 12, dedupeKey: `youtube.thumbnail:${post.id}` });
    if (row!.playlist_status === 'pending') await enqueue('youtube.post.playlist', { postId: post.id }, { delayMs: 5_000, maxAttempts: 4, dedupeKey: `youtube.playlist:${post.id}` });
    await enqueue('youtube.post.check', { postId: post.id }, { delayMs: 60_000, maxAttempts: 3, dedupeKey: `youtube.post.check:${post.id}` });
    if (publishAt) await queueWentLive(row!);
    await enqueue('youtube.insights.sync', { channelId: ch.id }, { delayMs: 2 * 60_000, dedupeKey: `youtube.insights.sync:${ch.id}` });
  } catch (err) {
    const msg = err instanceof MediaProblem ? err.message : explainYouTubeError(err);
    const yt = err instanceof YouTubeError ? err : null;
    // network trouble or YouTube busy: the upload session stays, the next try continues where it stopped
    const tries = post.attempts + 1;
    if (yt && yt.isTransient && !yt.isQuota && tries < 8) {
      await sql`UPDATE youtube_posts SET status = 'scheduled', error = ${`Upload paused: ${msg}. igauto tries again.`}, updated_at = now() WHERE id = ${post.id}`;
      throw new RetryLater(msg, Math.min(30 * 60_000, 30_000 * 2 ** tries));
    }
    return fail(post, ch, msg);
  } finally {
    if (src?.temp) await fs.rm(src.file, { force: true });
  }
}

registerJob('youtube.post.upload', async ({ postId }) => {
  await uploadYouTubePost(postId);
});

async function queueWentLive(post: YouTubePostRow) {
  await sql`DELETE FROM jobs WHERE dedupe_key = ${`youtube.post.live:${post.id}`} AND status = 'pending'`;
  await enqueue('youtube.post.live', { postId: post.id }, { runAt: new Date(new Date(post.scheduled_at).getTime() + 60_000), maxAttempts: 20, dedupeKey: `youtube.post.live:${post.id}` });
}

/** Read the video's state on YouTube and apply it */
async function readState(post: YouTubePostRow, ch: YouTubeChannelRow) {
  const r: any = await withYouTube(ch, (c) => c.videos([post.video_id!], 'status,processingDetails,snippet'));
  const v = r.items?.[0];
  if (!v) return { gone: true as const };
  const st = {
    uploadStatus: v.status?.uploadStatus ?? null,
    privacyStatus: v.status?.privacyStatus ?? null,
    publishAt: v.status?.publishAt ?? null,
    failureReason: v.status?.failureReason ?? null,
    rejectionReason: v.status?.rejectionReason ?? null,
    processing: v.processingDetails?.processingStatus ?? null,
  };
  await sql`UPDATE youtube_posts SET youtube_status = ${sql.json(st)}, updated_at = now() WHERE id = ${post.id}`;
  return { gone: false as const, st };
}

const REJECTIONS: Record<string, string> = {
  duplicate: 'YouTube rejected the video as a duplicate of one already on the channel',
  copyright: 'YouTube rejected the video for copyright',
  inappropriate: 'YouTube rejected the video as inappropriate',
  length: 'YouTube rejected the video because it is too long for this channel (verify the channel to upload videos over 15 minutes)',
  termsOfUse: 'YouTube rejected the video for breaking its terms of use',
  trademark: 'YouTube rejected the video for trademark reasons',
  uploaderAccountClosed: 'The channel was closed',
  uploaderAccountSuspended: 'The channel is suspended',
  claim: 'YouTube rejected the video because of a claim',
};

/** After the upload: processing result (rejected, failed, processed) */
registerJob('youtube.post.check', async ({ postId }) => {
  const [post] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${postId}`;
  if (!post?.video_id || !['waiting', 'published'].includes(post.status)) return;
  const [ch] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${post.channel_id}`;
  if (!ch) return;
  const s = await readState(post, ch);
  if (s.gone) {
    await fail(post, ch, 'The video is no longer on YouTube (deleted?)');
    return;
  }
  const { st } = s;
  if (st.uploadStatus === 'rejected' || st.uploadStatus === 'failed' || st.uploadStatus === 'deleted') {
    const why = st.uploadStatus === 'rejected' ? REJECTIONS[st.rejectionReason ?? ''] ?? `YouTube rejected the video (${st.rejectionReason ?? 'no reason given'})`
      : st.uploadStatus === 'failed' ? `YouTube could not process the video (${st.failureReason ?? 'unknown'}). Check the file and try again.` : 'The video was deleted on YouTube';
    await fail(post, ch, why);
    return;
  }
  if (st.uploadStatus === 'processed') {
    if (post.status === 'published' && post.first_comment_status === 'pending' && post.privacy !== 'private') {
      await enqueue('youtube.post.first_comment', { postId }, { maxAttempts: 6, dedupeKey: `youtube.first_comment:${postId}` });
    }
    return;
  }
  // still processing: look again (up to ~3 hours)
  const age = Date.now() - new Date(post.uploaded_at ?? post.updated_at).getTime();
  if (age < 3 * 3600_000) throw new RetryLater('still processing', age < 10 * 60_000 ? 60_000 : 5 * 60_000);
});

/** At the scheduled time: confirm YouTube made it public, then the first comment */
registerJob('youtube.post.live', async ({ postId }) => {
  const [post] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${postId}`;
  if (!post?.video_id || post.status !== 'waiting') return;
  const [ch] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${post.channel_id}`;
  if (!ch) return;
  let s;
  try {
    s = await readState(post, ch);
  } catch (err) {
    if (err instanceof YouTubeError && (err.isTransient || err.isQuota)) throw new RetryLater(err.message, 5 * 60_000);
    throw err;
  }
  if (s.gone) return fail(post, ch, 'The video is no longer on YouTube (deleted?)');
  if (s.st.privacyStatus === 'public') {
    const [row] = await sql<YouTubePostRow[]>`
      UPDATE youtube_posts SET status = 'published', published_at = COALESCE(published_at, now()), updated_at = now() WHERE id = ${postId} AND status = 'waiting' RETURNING *`;
    if (row) {
      await emit({ type: 'youtube.post_published', workspaceId: post.workspace_id, data: { post_id: postId, channel: ch.title, video_id: post.video_id, url: post.video_url } });
      if (row.first_comment_status === 'pending') await enqueue('youtube.post.first_comment', { postId }, { maxAttempts: 6, dedupeKey: `youtube.first_comment:${postId}` });
      await enqueue('youtube.insights.sync', { channelId: ch.id }, { delayMs: 5 * 60_000, dedupeKey: `youtube.insights.sync:${ch.id}` });
    }
    return;
  }
  if (!s.st.publishAt) {
    // someone took the schedule off in YouTube Studio
    await sql`UPDATE youtube_posts SET status = 'cancelled', error = 'The schedule was removed on YouTube (the video is private)', updated_at = now() WHERE id = ${postId}`;
    return;
  }
  const late = Date.now() - new Date(post.scheduled_at).getTime();
  if (late < 2 * 3600_000) throw new RetryLater('not public yet', 5 * 60_000);
  await sql`UPDATE youtube_posts SET error = 'YouTube had not made the video public 2 hours after the scheduled time. Check YouTube Studio.', updated_at = now() WHERE id = ${postId}`;
});

registerJob('youtube.post.thumbnail', async ({ postId }) => {
  const [post] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${postId}`;
  if (!post?.video_id || post.thumbnail_status !== 'pending' || !post.thumbnail_url) return;
  const [ch] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${post.channel_id}`;
  if (!ch) return;
  let src: { file: string; temp: boolean } | null = null;
  try {
    src = await localFile(post.thumbnail_url);
    const fh = await fs.open(src.file, 'r');
    const head = Buffer.alloc(32);
    await fh.read(head, 0, 32, 0);
    await fh.close();
    const mime = sniffMime(head) ?? 'image/jpeg';
    await withYouTube(ch, (c) => c.setThumbnail(post.video_id!, src!.file, mime));
    await sql`UPDATE youtube_posts SET thumbnail_status = 'set', thumbnail_error = NULL, updated_at = now() WHERE id = ${postId}`;
  } catch (err) {
    const msg = err instanceof MediaProblem ? err.message : explainYouTubeError(err);
    const yt = err instanceof YouTubeError ? err : null;
    // Shorts take a custom thumbnail only after processing; YouTube answers with an error until then
    const notYet = yt && (yt.isTransient || /process|not.*ready|invalidVideo|videoNotFound/i.test(`${yt.reason} ${yt.message}`));
    const since = Date.now() - new Date(post.uploaded_at ?? post.updated_at).getTime();
    if (notYet && since < 90 * 60_000) throw new RetryLater(msg, 3 * 60_000);
    await sql`UPDATE youtube_posts SET thumbnail_status = 'failed', thumbnail_error = ${msg.slice(0, 500)}, updated_at = now() WHERE id = ${postId}`;
  } finally {
    if (src?.temp) await fs.rm(src.file, { force: true });
  }
});

registerJob('youtube.post.playlist', async ({ postId }, job) => {
  const [post] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${postId}`;
  if (!post?.video_id || post.playlist_status !== 'pending' || !post.playlist_id) return;
  const [ch] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${post.channel_id}`;
  if (!ch) return;
  try {
    await withYouTube(ch, (c) => c.addToPlaylist(post.playlist_id!, post.video_id!));
    await sql`UPDATE youtube_posts SET playlist_status = 'added', playlist_error = NULL WHERE id = ${postId}`;
  } catch (err) {
    const yt = err instanceof YouTubeError ? err : null;
    if (yt?.isTransient && job.attempts < 4) throw err;
    await sql`UPDATE youtube_posts SET playlist_status = 'failed', playlist_error = ${explainYouTubeError(err).slice(0, 500)} WHERE id = ${postId}`;
  }
});

// ---------------------------------------------------------------- first comment

registerJob('youtube.post.first_comment', async ({ postId }, job) => {
  const [post] = await sql<YouTubePostRow[]>`SELECT * FROM youtube_posts WHERE id = ${postId}`;
  if (!post || post.status !== 'published' || post.first_comment_status !== 'pending' || !post.first_comment || !post.video_id) return;
  const [ch] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${post.channel_id}`;
  if (!ch) return;
  const text = post.first_comment.trim();
  await sql`UPDATE youtube_posts SET first_comment_attempts = first_comment_attempts + 1 WHERE id = ${postId}`;
  try {
    if (job.attempts > 1) {
      // make sure an earlier try did not post it already
      const list: any = await withYouTube(ch, (c) => c.commentThreads({ videoId: post.video_id!, order: 'time', maxResults: 50 }));
      const mine = (list.items ?? []).find((t: any) => t.snippet?.topLevelComment?.snippet?.authorChannelId?.value === ch.channel_id && String(t.snippet?.topLevelComment?.snippet?.textOriginal ?? t.snippet?.topLevelComment?.snippet?.textDisplay ?? '').trim() === text);
      if (mine) {
        await sql`UPDATE youtube_posts SET first_comment_status = 'posted', first_comment_id = ${String(mine.id)}, first_comment_error = NULL, first_comment_at = now() WHERE id = ${postId}`;
        return;
      }
    }
    const d: any = await withYouTube(ch, (c) => c.topLevelComment(post.video_id!, text));
    const commentId = d?.id ? String(d.id) : null;
    await sql`UPDATE youtube_posts SET first_comment_status = 'posted', first_comment_id = ${commentId}, first_comment_error = NULL, first_comment_at = now(), updated_at = now() WHERE id = ${postId}`;
    await emit({ type: 'youtube.first_comment_posted', workspaceId: post.workspace_id, data: { post_id: postId, video_id: post.video_id, comment_id: commentId, text } });
  } catch (err) {
    const message = explainYouTubeError(err);
    const yt = err instanceof YouTubeError ? err : null;
    const final = job.attempts >= 6 || (yt && (yt.isAuthError || yt.isScopeError || yt.reason === 'commentsDisabled' || yt.status === 403));
    await sql`UPDATE youtube_posts SET first_comment_status = ${final ? 'failed' : 'pending'}, first_comment_error = ${message}, updated_at = now() WHERE id = ${postId}`;
    if (final) {
      logger.warn({ postId, err: message }, 'youtube first comment failed');
      return;
    }
    throw err;
  }
});

export async function setYouTubeFirstComment(id: string, text: string | null) {
  const post = await getYouTubePost(id);
  const clean = cleanComment(text);
  if (['scheduled', 'uploading', 'waiting'].includes(post.status)) {
    const [row] = await sql<YouTubePostRow[]>`
      UPDATE youtube_posts SET first_comment = ${clean},
        first_comment_status = CASE WHEN ${clean}::text IS NULL THEN NULL WHEN video_id IS NOT NULL THEN 'pending' ELSE NULL END,
        first_comment_error = NULL, updated_at = now() WHERE id = ${id} RETURNING *`;
    return row;
  }
  if (post.status !== 'published') throw new HttpError(409, `A first comment can be set on scheduled or published posts (this one is ${post.status})`);
  if (post.first_comment_status === 'posted') throw new HttpError(409, 'The first comment is already on this video. Edit or delete it on YouTube.');
  if (!clean) {
    const [row] = await sql<YouTubePostRow[]>`UPDATE youtube_posts SET first_comment = NULL, first_comment_status = NULL, first_comment_error = NULL WHERE id = ${id} RETURNING *`;
    return row;
  }
  if (post.privacy === 'private') throw new HttpError(409, 'The video is private, so it can not get a public comment');
  const [row] = await sql<YouTubePostRow[]>`UPDATE youtube_posts SET first_comment = ${clean}, first_comment_status = 'pending', first_comment_error = NULL, updated_at = now() WHERE id = ${id} RETURNING *`;
  await enqueue('youtube.post.first_comment', { postId: id }, { maxAttempts: 6, dedupeKey: `youtube.first_comment:${id}` });
  return row;
}
