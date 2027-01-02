import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { onlyGiven } from '../util/patch.js';
import { inWs, requireWs } from '../context.js';
import { RetryLater, enqueue, registerJob } from '../jobs.js';
import { getTikTokApp, urls } from '../settings.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import { MediaProblem, mediaUrlsForPublish, resolvePostMedia } from './postMedia.js';
import { TikTokAccountRow, getTikTokAccount, withTikTok } from './tiktok.js';
import { PUBLISH_FAIL_REASONS, TikTokError, explainTikTokError } from '../tiktokApi.js';

/**
 * TikTok post scheduler: video and photo posts published through /business/video/publish/ and /business/photo/publish/.
 * TikTok downloads the media from igauto's /media/ address (a verified URL property), then reports the result through
 * the status endpoint (polled here) and the post webhooks.
 */

export const PRIVACY_LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'] as const;
export const TIKTOK_POST_STATUSES = ['scheduled', 'publishing', 'processing', 'published', 'sent_to_inbox', 'failed', 'cancelled'] as const;
/** TikTok's comment length limit */
export const TT_COMMENT_MAX = 1200;

export const tiktokPostInput = z.object({
  account_id: z.string().uuid(),
  post_type: z.enum(['video', 'photo']),
  /** igauto media URLs, public URLs on a verified property, Google Drive / Dropbox links, or media ids */
  media_urls: z.array(z.string().min(1).max(2000)).max(35).default([]),
  media_ids: z.array(z.string().uuid()).max(35).default([]),
  caption: z.string().max(4000).default(''),
  title: z.string().max(90).optional(),
  privacy_level: z.enum(PRIVACY_LEVELS).optional(),
  photo_cover_index: z.number().int().min(0).max(34).default(0),
  thumbnail_offset_ms: z.number().int().min(0).max(600_000).optional(),
  disable_comment: z.boolean().default(false),
  disable_duet: z.boolean().default(false),
  disable_stitch: z.boolean().default(false),
  auto_add_music: z.boolean().default(false),
  is_ai_generated: z.boolean().default(false),
  is_brand_organic: z.boolean().default(false),
  is_branded_content: z.boolean().default(false),
  upload_to_draft: z.boolean().default(false),
  scheduled_at: z.string().datetime({ offset: true }).optional(),
  first_comment: z.string().max(TT_COMMENT_MAX).optional(),
  source: z.enum(['manual', 'mcp']).default('manual'),
});

export interface TikTokPostRow {
  id: string;
  workspace_id: string;
  account_id: string;
  post_type: 'video' | 'photo';
  media_urls: string[];
  media_ids: (string | null)[] | null;
  caption: string;
  title: string | null;
  privacy_level: string | null;
  photo_cover_index: number;
  thumbnail_offset_ms: number | null;
  disable_comment: boolean;
  disable_duet: boolean;
  disable_stitch: boolean;
  auto_add_music: boolean;
  is_ai_generated: boolean;
  is_brand_organic: boolean;
  is_branded_content: boolean;
  upload_to_draft: boolean;
  scheduled_at: Date;
  status: string;
  source: string;
  publish_id: string | null;
  post_id: string | null;
  share_url: string | null;
  error: string | null;
  attempts: number;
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

function cleanComment(text: unknown, draft: boolean): string | null {
  if (text == null) return null;
  const t = String(text).trim();
  if (!t) return null;
  if (draft) throw new HttpError(400, 'A post sent to the TikTok inbox as a draft is finished in the TikTok app, so igauto can not add a first comment to it');
  if (t.length > TT_COMMENT_MAX) throw new HttpError(400, `TikTok comments can be up to ${TT_COMMENT_MAX} characters`);
  return t;
}

function checkRules(i: z.infer<typeof tiktokPostInput>, count: number) {
  if (i.post_type === 'video' && count !== 1) throw new HttpError(400, 'A TikTok video post takes exactly one video');
  if (i.post_type === 'photo' && (count < 1 || count > 35)) throw new HttpError(400, 'A TikTok photo post takes 1 to 35 photos');
  if (i.post_type === 'photo' && !i.upload_to_draft && !i.privacy_level) {
    throw new HttpError(400, 'Choose who can see the photo post (privacy_level). TikTok does not allow a default.');
  }
  if (i.is_branded_content && i.privacy_level === 'SELF_ONLY') throw new HttpError(400, 'Branded content can not be private on TikTok. Choose another privacy level.');
  if (i.post_type === 'photo' && i.photo_cover_index >= count) throw new HttpError(400, `Cover photo number ${i.photo_cover_index + 1} does not exist (the post has ${count} photos)`);
  if (i.post_type === 'video' && i.caption.length > 2200) throw new HttpError(400, 'TikTok video captions can be up to 2,200 characters');
  if (i.post_type === 'photo' && i.caption.length > 4000) throw new HttpError(400, 'TikTok photo captions can be up to 4,000 characters');
  const mentions = i.caption.match(/@[A-Za-z0-9._]+/g) ?? [];
  if (mentions.length > 30) throw new HttpError(400, 'TikTok allows up to 30 mentions in a caption');
}

const postKind = (type: string, count: number) => (type === 'video' ? 'reel' : count > 1 ? 'carousel' : 'image');

export async function listTikTokPosts(opts: { accountId?: string; status?: string; from?: string; to?: string; limit?: number } = {}) {
  const rows = await sql<(TikTokPostRow & { account_username: string })[]>`
    SELECT p.*, a.username AS account_username FROM tiktok_posts p JOIN tiktok_accounts a ON a.id = p.account_id
    WHERE ${inWs('p.workspace_id')}
      AND (${opts.accountId ?? null}::uuid IS NULL OR p.account_id = ${opts.accountId ?? null}::uuid)
      AND (${opts.status ?? null}::text IS NULL OR p.status = ${opts.status ?? null})
      AND (${opts.from ?? null}::timestamptz IS NULL OR p.scheduled_at >= ${opts.from ?? null}::timestamptz)
      AND (${opts.to ?? null}::timestamptz IS NULL OR p.scheduled_at < ${opts.to ?? null}::timestamptz)
    ORDER BY p.scheduled_at DESC LIMIT ${Math.min(Math.max(opts.limit ?? 200, 1), 500)}`;
  return rows;
}

export async function getTikTokPost(id: string): Promise<TikTokPostRow> {
  const [r] = await sql<TikTokPostRow[]>`SELECT * FROM tiktok_posts WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'TikTok post not found');
  return r;
}

async function queuePublish(id: string, when: Date) {
  await enqueue('tiktok.post.publish', { postId: id }, { runAt: when, maxAttempts: 4, dedupeKey: `tiktok.post.publish:${id}` });
}

export async function createTikTokPost(raw: unknown) {
  const p = tiktokPostInput.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid TikTok post', p.error.issues.slice(0, 10));
  const i = p.data;
  const acc = await getTikTokAccount(i.account_id);
  const refs = [...i.media_urls, ...i.media_ids].map((r) => r.trim()).filter(Boolean);
  if (!refs.length) throw new HttpError(400, 'Give the media: media_ids from an upload, or media_urls (igauto media link, Google Drive or Dropbox share link)');
  checkRules(i, refs.length);
  const firstComment = cleanComment(i.first_comment, i.upload_to_draft);
  const media = await resolvePostMedia(refs, postKind(i.post_type, refs.length));
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date();
  if (when.getTime() > Date.now() + 365 * 86400_000) throw new HttpError(400, 'Posts can be scheduled up to one year ahead');
  const [row] = await sql<TikTokPostRow[]>`
    INSERT INTO tiktok_posts (workspace_id, account_id, post_type, media_urls, media_ids, caption, title, privacy_level, photo_cover_index,
      thumbnail_offset_ms, disable_comment, disable_duet, disable_stitch, auto_add_music, is_ai_generated, is_brand_organic, is_branded_content,
      upload_to_draft, scheduled_at, source, first_comment)
    VALUES (${requireWs()}, ${acc.id}, ${i.post_type}, ${media.urls}, ${media.ids as any}, ${i.caption}, ${i.title ?? null}, ${i.privacy_level ?? null},
      ${i.photo_cover_index}, ${i.thumbnail_offset_ms ?? null}, ${i.disable_comment}, ${i.disable_duet}, ${i.disable_stitch}, ${i.auto_add_music},
      ${i.is_ai_generated}, ${i.is_brand_organic}, ${i.is_branded_content}, ${i.upload_to_draft}, ${when}, ${i.source}, ${firstComment})
    RETURNING *`;
  await queuePublish(row!.id, when);
  return withNotes(row!);
}

/** Hints shown with a post: what still blocks publishing */
async function withNotes(row: TikTokPostRow) {
  const app = await getTikTokApp();
  const notes: string[] = [];
  if (app?.mediaProperty?.status !== 'verified' && row.media_urls.some((u) => u.startsWith(urls().tiktokMediaPrefix))) {
    notes.push('The igauto media address is not verified with TikTok yet (Settings > TikTok app > Verify media address). TikTok refuses to download media until it is.');
  }
  return { ...row, notes };
}

export async function updateTikTokPost(id: string, raw: unknown) {
  const post = await getTikTokPost(id);
  if (post.status !== 'scheduled') throw new HttpError(409, `Only scheduled posts can be changed (this one is ${post.status})`);
  const p = tiktokPostInput.partial().omit({ account_id: true, media_urls: true, media_ids: true, post_type: true, source: true }).safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid change', p.error.issues.slice(0, 10));
  const i = onlyGiven(p.data, raw);
  const merged = {
    ...post,
    caption: i.caption ?? post.caption,
    title: i.title ?? post.title,
    privacy_level: i.privacy_level ?? post.privacy_level,
    photo_cover_index: i.photo_cover_index ?? post.photo_cover_index,
    disable_comment: i.disable_comment ?? post.disable_comment,
    disable_duet: i.disable_duet ?? post.disable_duet,
    disable_stitch: i.disable_stitch ?? post.disable_stitch,
    auto_add_music: i.auto_add_music ?? post.auto_add_music,
    is_ai_generated: i.is_ai_generated ?? post.is_ai_generated,
    is_brand_organic: i.is_brand_organic ?? post.is_brand_organic,
    is_branded_content: i.is_branded_content ?? post.is_branded_content,
    upload_to_draft: i.upload_to_draft ?? post.upload_to_draft,
    thumbnail_offset_ms: i.thumbnail_offset_ms ?? post.thumbnail_offset_ms,
  };
  checkRules({ ...merged, media_urls: [], media_ids: [], source: 'manual', title: merged.title ?? undefined, privacy_level: (merged.privacy_level ?? undefined) as any, thumbnail_offset_ms: merged.thumbnail_offset_ms ?? undefined } as any, post.media_urls.length);
  const firstComment = i.first_comment !== undefined ? cleanComment(i.first_comment, merged.upload_to_draft) : merged.upload_to_draft ? null : post.first_comment;
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date(post.scheduled_at);
  const [row] = await sql<TikTokPostRow[]>`
    UPDATE tiktok_posts SET caption = ${merged.caption}, title = ${merged.title}, privacy_level = ${merged.privacy_level},
      photo_cover_index = ${merged.photo_cover_index}, disable_comment = ${merged.disable_comment}, disable_duet = ${merged.disable_duet},
      disable_stitch = ${merged.disable_stitch}, auto_add_music = ${merged.auto_add_music}, is_ai_generated = ${merged.is_ai_generated},
      is_brand_organic = ${merged.is_brand_organic}, is_branded_content = ${merged.is_branded_content}, upload_to_draft = ${merged.upload_to_draft},
      thumbnail_offset_ms = ${merged.thumbnail_offset_ms}, first_comment = ${firstComment}, scheduled_at = ${when}, updated_at = now()
    WHERE id = ${id} AND status = 'scheduled' RETURNING *`;
  if (!row) throw new HttpError(409, 'The post started publishing meanwhile');
  if (i.scheduled_at) {
    await sql`DELETE FROM jobs WHERE dedupe_key = ${`tiktok.post.publish:${id}`} AND status = 'pending'`;
    await queuePublish(id, when);
  }
  return withNotes(row);
}

export async function cancelTikTokPost(id: string) {
  const [row] = await sql<TikTokPostRow[]>`UPDATE tiktok_posts SET status = 'cancelled', updated_at = now() WHERE id = ${id} AND status = 'scheduled' AND ${inWs('workspace_id')} RETURNING *`;
  if (!row) {
    const p = await getTikTokPost(id);
    throw new HttpError(409, `Only scheduled posts can be cancelled (this one is ${p.status})`);
  }
  await sql`DELETE FROM jobs WHERE dedupe_key = ${`tiktok.post.publish:${id}`} AND status = 'pending'`;
  return row;
}

export async function retryTikTokPost(id: string, when?: string) {
  const post = await getTikTokPost(id);
  if (post.status !== 'failed' && post.status !== 'cancelled') throw new HttpError(409, 'Only failed or cancelled posts can be tried again');
  const at = when ? new Date(when) : new Date();
  const [row] = await sql<TikTokPostRow[]>`
    UPDATE tiktok_posts SET status = 'scheduled', error = NULL, publish_id = NULL, attempts = 0, scheduled_at = ${at}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  await queuePublish(id, at);
  return withNotes(row!);
}

export async function deleteTikTokPost(id: string) {
  const post = await getTikTokPost(id);
  if (post.status === 'publishing' || post.status === 'processing') throw new HttpError(409, 'This post is being published right now');
  await sql`DELETE FROM tiktok_posts WHERE id = ${id}`;
  await sql`DELETE FROM jobs WHERE dedupe_key = ${`tiktok.post.publish:${id}`} AND status = 'pending'`;
  return { ok: true, note: post.status === 'published' ? 'Removed from igauto only. The post stays on TikTok; delete it in the TikTok app.' : undefined };
}

// ---------------------------------------------------------------- publishing

async function fail(post: TikTokPostRow, acc: TikTokAccountRow | null, message: string) {
  await sql`UPDATE tiktok_posts SET status = 'failed', error = ${message.slice(0, 1000)}, updated_at = now() WHERE id = ${post.id}`;
  await emit({ type: 'tiktok.post_failed', workspaceId: post.workspace_id, data: { post_id: post.id, account: acc?.username ?? null, error: message } });
}

function postInfo(post: TikTokPostRow) {
  if (post.upload_to_draft) return post.post_type === 'video' ? { upload_to_draft: true } : { is_draft: true, title: post.title ?? undefined, caption: post.caption || undefined, is_brand_organic: post.is_brand_organic, is_branded_content: post.is_branded_content, privacy_level: post.privacy_level ?? 'SELF_ONLY' };
  const common = {
    caption: post.caption || undefined,
    is_brand_organic: post.is_brand_organic,
    is_branded_content: post.is_branded_content,
    disable_comment: post.disable_comment,
    ...(post.is_ai_generated ? { is_ai_generated: true } : {}),
  };
  if (post.post_type === 'video') {
    return { ...common, disable_duet: post.disable_duet, disable_stitch: post.disable_stitch, ...(post.thumbnail_offset_ms != null ? { thumbnail_offset: post.thumbnail_offset_ms } : {}) };
  }
  return { ...common, privacy_level: post.privacy_level, title: post.title ?? undefined, auto_add_music: post.auto_add_music };
}

export async function publishTikTokPost(postId: string, attempt: number) {
  const [post] = await sql<TikTokPostRow[]>`SELECT * FROM tiktok_posts WHERE id = ${postId}`;
  if (!post || post.status !== 'scheduled') return;
  const [acc] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${post.account_id}`;
  if (!acc) return fail(post, null, 'The TikTok account was removed');
  if (acc.status === 'token_expired') return fail(post, acc, `@${acc.username}'s TikTok login expired. Reconnect it on the TikTok page, then press Retry.`);

  let mediaUrls: string[];
  try {
    const r = await mediaUrlsForPublish({ ...post, post_type: postKind(post.post_type, post.media_urls.length) });
    mediaUrls = r.urls;
    if (r.changed) await sql`UPDATE tiktok_posts SET media_urls = ${mediaUrls} WHERE id = ${post.id}`;
  } catch (err) {
    if (err instanceof RetryLater) throw err;
    return fail(post, acc, (err as Error).message);
  }

  // Claim it, so a second worker or retry never posts twice
  const [claimed] = await sql`UPDATE tiktok_posts SET status = 'publishing', attempts = attempts + 1, updated_at = now() WHERE id = ${post.id} AND status = 'scheduled' RETURNING id`;
  if (!claimed) return;
  try {
    const data: any = await withTikTok(acc, (c) =>
      post.post_type === 'video'
        ? c.publishVideo({ video_url: mediaUrls[0]!, post_info: postInfo(post) })
        : c.publishPhoto({ photo_images: mediaUrls, photo_cover_index: post.photo_cover_index, post_info: postInfo(post) }),
    );
    const publishId = String(data.share_id ?? data.publish_id ?? '');
    if (!publishId) throw new TikTokError('TikTok did not return a publish id', 200, null, data);
    await sql`UPDATE tiktok_posts SET status = 'processing', publish_id = ${publishId}, error = NULL, updated_at = now() WHERE id = ${post.id}`;
    await enqueue('tiktok.post.status', { postId: post.id }, { delayMs: 20_000, maxAttempts: 8, dedupeKey: `tiktok.post.status:${post.id}` });
  } catch (err) {
    const msg = explainTikTokError(err);
    const tt = err instanceof TikTokError ? err : null;
    // A network failure after sending may still have posted: never send it again on our own
    if (tt && tt.status === 0) return fail(post, acc, `${msg}. TikTok may or may not have received the post. Check the account in the TikTok app before pressing Retry.`);
    const retryable = tt && (tt.isRateLimit || tt.status >= 500) && attempt < 4;
    if (retryable) {
      await sql`UPDATE tiktok_posts SET status = 'scheduled', error = ${msg}, updated_at = now() WHERE id = ${post.id}`;
      throw new Error(msg);
    }
    return fail(post, acc, msg);
  }
}

registerJob('tiktok.post.publish', async ({ postId }, job) => {
  await publishTikTokPost(postId, job.attempts);
});

/** Apply a status from the status endpoint or a post webhook. Returns true when the post reached a final state. */
export async function applyPublishStatus(post: TikTokPostRow, s: { status?: string; reason?: string | null; post_ids?: string[] | null }): Promise<boolean> {
  const [acc] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${post.account_id}`;
  const status = String(s.status ?? '').toUpperCase();
  if (status === 'FAILED') {
    const reason = String(s.reason ?? 'unknown');
    await fail(post, acc ?? null, PUBLISH_FAIL_REASONS[reason] ? `${PUBLISH_FAIL_REASONS[reason]} (${reason})` : `TikTok could not publish the post: ${reason}`);
    return true;
  }
  if (status === 'SEND_TO_USER_INBOX') {
    await sql`UPDATE tiktok_posts SET status = 'sent_to_inbox', published_at = now(), updated_at = now() WHERE id = ${post.id}`;
    await emit({ type: 'tiktok.post_published', workspaceId: post.workspace_id, data: { post_id: post.id, account: acc?.username, draft: true } });
    return true;
  }
  if (status === 'PUBLISH_COMPLETE' || status === 'PUBLICLY_AVAILABLE') {
    const postId = s.post_ids?.[0] ? String(s.post_ids[0]) : null;
    const shareUrl = postId && acc?.username ? `https://www.tiktok.com/@${acc.username}/${post.post_type === 'photo' ? 'photo' : 'video'}/${postId}` : null;
    const wantsComment = !!post.first_comment && !post.upload_to_draft;
    const [row] = await sql<TikTokPostRow[]>`
      UPDATE tiktok_posts SET status = 'published', published_at = COALESCE(published_at, now()),
        post_id = COALESCE(${postId}, post_id), share_url = COALESCE(${shareUrl}, share_url),
        first_comment_status = CASE WHEN ${wantsComment} AND first_comment_status IS NULL THEN 'pending' ELSE first_comment_status END,
        error = NULL, updated_at = now()
      WHERE id = ${post.id} RETURNING *`;
    if (post.status !== 'published') {
      await emit({ type: 'tiktok.post_published', workspaceId: post.workspace_id, data: { post_id: post.id, account: acc?.username, tiktok_post_id: row!.post_id, url: row!.share_url } });
    }
    if (row!.post_id && row!.first_comment_status === 'pending') {
      await enqueue('tiktok.post.first_comment', { postId: post.id }, { maxAttempts: 6, dedupeKey: `tiktok.first_comment:${post.id}` });
    }
    // done once TikTok gave the post id (it can take a few minutes after "complete" for public posts)
    return !!row!.post_id || post.privacy_level === 'SELF_ONLY';
  }
  return false;
}

registerJob('tiktok.post.status', async ({ postId }) => {
  const [post] = await sql<TikTokPostRow[]>`SELECT * FROM tiktok_posts WHERE id = ${postId}`;
  if (!post?.publish_id || !['processing', 'published'].includes(post.status) || (post.status === 'published' && post.post_id)) return;
  const [acc] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${post.account_id}`;
  if (!acc) return;
  const age = Date.now() - new Date(post.updated_at).getTime();
  let s: any;
  try {
    s = await withTikTok(acc, (c) => c.publishStatus(post.publish_id!));
  } catch (err) {
    if (err instanceof TikTokError && (err.isRateLimit || err.status === 0 || err.status >= 500)) throw new RetryLater(err.message, 60_000);
    throw err;
  }
  const final = await applyPublishStatus(post, s);
  if (final) return;
  const started = new Date(post.published_at ?? post.updated_at).getTime();
  if (post.status === 'processing' && Date.now() - started > 90 * 60_000) {
    await fail(post, acc, 'TikTok was still processing the post after 90 minutes. Check the TikTok app; press Retry only if it is not there.');
    return;
  }
  if (post.status === 'published' && Date.now() - started > 30 * 60_000) {
    // stop waiting for the post id
    await sql`UPDATE tiktok_posts SET first_comment_status = 'failed', first_comment_error = 'TikTok did not give the post id, so the comment could not be added'
      WHERE id = ${post.id} AND first_comment_status = 'pending'`;
    return;
  }
  throw new RetryLater('still processing', age < 5 * 60_000 ? 20_000 : 60_000);
});

// ---------------------------------------------------------------- first comment

registerJob('tiktok.post.first_comment', async ({ postId }, job) => {
  const [post] = await sql<TikTokPostRow[]>`SELECT * FROM tiktok_posts WHERE id = ${postId}`;
  if (!post || post.status !== 'published' || post.first_comment_status !== 'pending' || !post.first_comment || !post.post_id) return;
  const [acc] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${post.account_id}`;
  if (!acc) return;
  const text = post.first_comment.trim();
  await sql`UPDATE tiktok_posts SET first_comment_attempts = first_comment_attempts + 1 WHERE id = ${postId}`;
  try {
    // on a retry, make sure the earlier try did not already post it
    if (job.attempts > 1) {
      const list: any = await withTikTok(acc, (c) => c.listComments(post.post_id!, { max_count: 30 }));
      const mine = (list.comments ?? []).find((c: any) => c.owner && String(c.text ?? '').trim() === text);
      if (mine) {
        await sql`UPDATE tiktok_posts SET first_comment_status = 'posted', first_comment_id = ${String(mine.comment_id)}, first_comment_error = NULL, first_comment_at = now() WHERE id = ${postId}`;
        return;
      }
    }
    const d: any = await withTikTok(acc, (c) => c.createComment(post.post_id!, text));
    const commentId = d.comment_id ? String(d.comment_id) : null;
    await sql`UPDATE tiktok_posts SET first_comment_status = 'posted', first_comment_id = ${commentId}, first_comment_error = NULL, first_comment_at = now(), updated_at = now() WHERE id = ${postId}`;
    await emit({ type: 'tiktok.first_comment_posted', workspaceId: post.workspace_id, data: { post_id: postId, tiktok_post_id: post.post_id, comment_id: commentId, text } });
  } catch (err) {
    const message = explainTikTokError(err);
    const final = job.attempts >= 6 || (err instanceof TikTokError && (err.isAuthError || err.isScopeError));
    await sql`UPDATE tiktok_posts SET first_comment_status = ${final ? 'failed' : 'pending'}, first_comment_error = ${message}, updated_at = now() WHERE id = ${postId}`;
    if (final) {
      logger.warn({ postId, err: message }, 'tiktok first comment failed');
      return;
    }
    throw err;
  }
});

export async function setTikTokFirstComment(id: string, text: string | null) {
  const post = await getTikTokPost(id);
  const clean = cleanComment(text, post.upload_to_draft);
  if (post.status === 'scheduled') {
    const [row] = await sql<TikTokPostRow[]>`UPDATE tiktok_posts SET first_comment = ${clean}, first_comment_status = NULL, first_comment_error = NULL, updated_at = now() WHERE id = ${id} RETURNING *`;
    return row;
  }
  if (post.status !== 'published') throw new HttpError(409, `A first comment can be set on scheduled or published posts (this one is ${post.status})`);
  if (post.first_comment_status === 'posted') throw new HttpError(409, 'The first comment is already on this post. Edit or delete it in the TikTok app.');
  if (!clean) {
    const [row] = await sql<TikTokPostRow[]>`UPDATE tiktok_posts SET first_comment = NULL, first_comment_status = NULL, first_comment_error = NULL WHERE id = ${id} RETURNING *`;
    return row;
  }
  if (!post.post_id) throw new HttpError(409, 'TikTok has not given the post id yet. Try again in a few minutes.');
  const [row] = await sql<TikTokPostRow[]>`UPDATE tiktok_posts SET first_comment = ${clean}, first_comment_status = 'pending', first_comment_error = NULL, updated_at = now() WHERE id = ${id} RETURNING *`;
  await enqueue('tiktok.post.first_comment', { postId: id }, { maxAttempts: 6, dedupeKey: `tiktok.first_comment:${id}` });
  return row;
}

// ---------------------------------------------------------------- webhooks

/** post.publish.* events */
export async function handlePostEvent(event: string, content: any) {
  const publishId = String(content?.publish_id ?? '');
  if (!publishId) return;
  const [post] = await sql<TikTokPostRow[]>`SELECT * FROM tiktok_posts WHERE publish_id = ${publishId}`;
  if (!post) return;
  if (event === 'post.publish.failed') await applyPublishStatus(post, { status: 'FAILED', reason: content.reason });
  else if (event === 'post.publish.complete') await applyPublishStatus(post, { status: 'PUBLISH_COMPLETE', post_ids: content.post_id ? [content.post_id] : null });
  else if (event === 'post.publish.publicly_available') await applyPublishStatus(post, { status: 'PUBLICLY_AVAILABLE', post_ids: content.post_id ? [content.post_id] : null });
  else if (event === 'post.publish.no_longer_publicly_available') {
    await sql`UPDATE tiktok_posts SET error = 'TikTok says the post is no longer public (removed or made private)', updated_at = now() WHERE id = ${post.id}`;
  }
}

/** Month view for the calendar: posts between two dates */
export async function tiktokCalendar(from: string, to: string, accountId?: string) {
  return listTikTokPosts({ from, to, accountId, limit: 500 });
}
