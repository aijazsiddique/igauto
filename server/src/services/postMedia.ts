/**
 * Media for posting: upload through MCP (base64, in one go or in chunks), one-time upload links
 * (PUT the raw file), and import from Google Drive / Dropbox / any public URL. igauto stores the file,
 * checks it against Instagram's specs, fixes what it can (ffmpeg) and serves it from its own public
 * /media URL, which is what Instagram downloads. Posting media is deleted automatically once it is no
 * longer needed (see media.cleanup), unless it was uploaded with keep=true.
 */
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { sql } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../util/errors.js';
import { inWs, requireWs } from '../context.js';
import { RetryLater, enqueue, registerJob, workerRunning } from '../jobs.js';
import { logger } from '../logger.js';
import { ALLOWED_MIME, mediaUrl } from './media.js';
import { MB, PostKind, checkForPost, downloadToFile, needsImport, prepareFile, resolveShareLink, sniffMime } from './mediaPrep.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tmpDir = () => path.join(config.uploadDir, '.tmp');
const maxBytes = () => config.maxMediaMb * MB;
const MAX_CHUNK = 8 * MB;

export interface MediaRow {
  id: string;
  workspace_id: string;
  filename: string;
  stored_name: string;
  mime: string;
  size: number;
  status: 'downloading' | 'processing' | 'ready' | 'error';
  source: string;
  source_url: string | null;
  auto_delete: boolean;
  probe: any;
  warnings: string[];
  error: string | null;
  created_at: Date;
  ready_at: Date | null;
}

/** What tools and the API return for a media file */
export function present(r: MediaRow) {
  const p = r.probe ?? {};
  return {
    id: r.id,
    status: r.status,
    url: r.status === 'ready' ? mediaUrl(r.stored_name) : null,
    filename: r.filename,
    mime: r.mime,
    size_mb: Math.round((Number(r.size) / MB) * 100) / 100,
    kind: p.kind ?? (r.mime.startsWith('image/') ? 'image' : r.mime.startsWith('video/') ? 'video' : 'other'),
    width: p.width ?? null,
    height: p.height ?? null,
    duration_s: p.duration_s ?? null,
    fits: r.status === 'ready' ? fitsSummary(r) : null,
    changes: p.changes ?? [],
    warnings: r.warnings ?? [],
    error: r.error,
    source: r.source,
    source_url: r.source_url,
    auto_delete: r.auto_delete,
    created_at: r.created_at,
    next_step:
      r.status === 'ready'
        ? `Pass "${r.id}" in schedule_post media_ids (or its url in media_urls).`
        : r.status === 'error'
          ? 'Fix the problem and upload or import again.'
          : 'Still being downloaded or checked. Call get_uploaded_media in a few seconds, or schedule the post now: it publishes once the file is ready.',
  };
}

function fitsSummary(r: MediaRow) {
  const kinds: PostKind[] = r.mime.startsWith('image/') ? ['image', 'story_image', 'carousel_item'] : r.mime.startsWith('video/') ? ['reel', 'story_video', 'carousel_item'] : [];
  const out: Record<string, true | string> = {};
  for (const k of kinds) {
    const e = checkForPost(r.probe, r.mime, k);
    out[k === 'image' ? 'photo_post' : k] = e.length ? e.join('; ') : true;
  }
  return out;
}

async function ensureSpace(bytes: number) {
  await fs.mkdir(tmpDir(), { recursive: true });
  try {
    const s = await fs.statfs(config.uploadDir);
    const free = Number(s.bavail) * Number(s.bsize);
    if (free - bytes < config.mediaMinFreeMb * MB) throw new HttpError(507, `Not enough free disk space on the server for this file (${Math.round(free / MB)} MB free)`);
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
}

function extFor(mime: string) {
  return ALLOWED_MIME[mime] ?? '';
}

function cleanName(name: string | null | undefined, fallback: string) {
  const n = (name ?? '').split(/[\\/]/).pop()!.replace(/[\x00-\x1f]/g, '').trim();
  return (n || fallback).slice(0, 200);
}

export async function getMediaRow(id: string, opts: { anyWorkspace?: boolean } = {}): Promise<MediaRow> {
  if (!UUID.test(id)) throw new HttpError(400, 'Invalid media id');
  const [r] = opts.anyWorkspace
    ? await sql<MediaRow[]>`SELECT * FROM media_files WHERE id = ${id}`
    : await sql<MediaRow[]>`SELECT * FROM media_files WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'Media not found (it may have been deleted automatically after publishing)');
  return r;
}

export async function getMedia(id: string) {
  return present(await getMediaRow(id));
}

/** Wait (up to `seconds`) until the file is ready or failed. Only waits when the background worker runs here. */
export async function waitForMedia(id: string, seconds: number) {
  const until = Date.now() + seconds * 1000;
  let r = await getMediaRow(id);
  while (workerRunning() && (r.status === 'downloading' || r.status === 'processing') && Date.now() < until) {
    await new Promise((res) => setTimeout(res, 700));
    r = await getMediaRow(id);
  }
  return r;
}

export async function listPostingMedia(opts: { limit?: number; status?: string } = {}) {
  const rows = await sql<MediaRow[]>`
    SELECT * FROM media_files WHERE ${inWs('workspace_id')}
      AND (${opts.status ?? null}::text IS NULL OR status = ${opts.status ?? null})
    ORDER BY created_at DESC LIMIT ${Math.min(opts.limit ?? 50, 200)}`;
  return rows.map(present);
}

/** Posts still waiting to publish that use this media */
async function pendingPostsUsing(id: string) {
  return sql<{ id: string; scheduled_at: Date }[]>`
    SELECT id, scheduled_at FROM scheduled_posts WHERE ${id}::uuid = ANY(media_ids) AND status IN ('scheduled', 'publishing')
    UNION ALL
    SELECT id, scheduled_at FROM youtube_posts WHERE (${id}::uuid = ANY(media_ids) OR thumbnail_media_id = ${id}::uuid) AND status IN ('scheduled', 'uploading')`;
}

export async function deletePostingMedia(id: string) {
  const r = await getMediaRow(id);
  const pending = await pendingPostsUsing(r.id);
  if (pending.length) throw new HttpError(409, `This media is used by ${pending.length} scheduled post(s) (${pending.map((p) => p.id).join(', ')}). Cancel those first.`);
  await sql`DELETE FROM media_files WHERE id = ${r.id}`;
  await fs.rm(path.join(config.uploadDir, path.basename(r.stored_name)), { force: true });
  return { deleted: r.id };
}

// ------------------------------------------------------------ storing a finished file

async function insertRow(o: { workspaceId: string; filename: string; mime: string; size: number; stored: string; status: string; source: string; sourceUrl?: string | null; keep: boolean }) {
  const [row] = await sql<MediaRow[]>`
    INSERT INTO media_files (workspace_id, filename, stored_name, mime, size, status, source, source_url, auto_delete)
    VALUES (${o.workspaceId}, ${o.filename}, ${o.stored}, ${o.mime}, ${o.size}, ${o.status}, ${o.source}, ${o.sourceUrl ?? null}, ${!o.keep})
    RETURNING *`;
  return row!;
}

/** Take a fully received temp file: check its real type, store it and queue the Instagram check / fix. */
async function adoptTempFile(tmp: string, o: { workspaceId: string; filename: string; mimeHint?: string | null; source: string; sourceUrl?: string | null; keep: boolean }) {
  const fh = await fs.open(tmp, 'r');
  const head = Buffer.alloc(4096);
  let size = 0;
  try {
    await fh.read(head, 0, head.length, 0);
    size = (await fh.stat()).size;
  } finally {
    await fh.close();
  }
  const sniffed = sniffMime(head);
  const mime = sniffed && sniffed !== 'text/html' ? sniffed : null;
  if (!mime || !ALLOWED_MIME[mime]) {
    await fs.rm(tmp, { force: true });
    if (sniffed === 'text/html') throw new HttpError(415, 'This is a web page, not a photo or video file');
    if (sniffed === 'image/heic' || sniffed === 'image/avif') throw new HttpError(415, 'HEIC/AVIF photos can\'t be posted. Export the photo as JPEG and upload that.');
    throw new HttpError(415, `Unsupported file type${o.mimeHint ? ` (${o.mimeHint})` : ''}. Photos: JPEG, PNG, WebP. Videos: MP4, MOV. Also PDF and audio for DMs.`);
  }
  const stored = `${crypto.randomUUID()}${extFor(mime)}`;
  await fs.rename(tmp, path.join(config.uploadDir, stored));
  const needsPrep = mime.startsWith('image/') || mime.startsWith('video/');
  const row = await insertRow({ ...o, mime, size, stored, status: needsPrep ? 'processing' : 'ready' });
  if (needsPrep) await enqueue('media.prepare', { mediaId: row.id }, { maxAttempts: 2, dedupeKey: `media.prepare:${row.id}` });
  else await sql`UPDATE media_files SET ready_at = now(), probe = ${sql.json({ kind: mime.startsWith('audio/') ? 'audio' : 'other', size })} WHERE id = ${row.id}`;
  return row;
}

async function failRow(id: string, err: unknown) {
  const msg = err instanceof HttpError ? err.message : `Processing failed: ${(err as Error)?.message ?? err}`;
  await sql`UPDATE media_files SET status = 'error', error = ${msg.slice(0, 1000)}, updated_at = now() WHERE id = ${id}`;
}

registerJob('media.prepare', async ({ mediaId }) => {
  const [r] = await sql<MediaRow[]>`SELECT * FROM media_files WHERE id = ${mediaId}`;
  if (!r || r.status !== 'processing') return;
  const input = path.join(config.uploadDir, path.basename(r.stored_name));
  const base = path.join(tmpDir(), crypto.randomUUID());
  await fs.mkdir(tmpDir(), { recursive: true });
  try {
    const out = await prepareFile(input, r.mime, base);
    let stored = r.stored_name;
    if (out.file !== input) {
      stored = `${crypto.randomUUID()}${out.ext || extFor(out.mime)}`;
      await fs.rename(out.file, path.join(config.uploadDir, stored));
      await fs.rm(input, { force: true });
    }
    const size = (await fs.stat(path.join(config.uploadDir, stored))).size;
    const probe = { ...out.probe, changes: out.changed };
    await sql`UPDATE media_files SET status = 'ready', stored_name = ${stored}, mime = ${out.mime}, size = ${size}, probe = ${sql.json(probe as any)},
      warnings = ${out.warnings}, error = NULL, ready_at = now(), updated_at = now() WHERE id = ${r.id}`;
  } catch (err) {
    logger.warn({ mediaId, err: (err as Error)?.message }, 'media prepare failed');
    await failRow(r.id, err);
  } finally {
    await fs.rm(`${base}.jpg`, { force: true });
    await fs.rm(`${base}.mp4`, { force: true });
  }
});

// ------------------------------------------------------------ import from a link

/** Start importing a Google Drive / Dropbox / public URL. Returns the media row (status downloading). */
export async function startImport(url: string, opts: { filename?: string; keep?: boolean } = {}) {
  resolveShareLink(url); // throws clear errors for folder links, Docs links, bad URLs
  await ensureSpace(0);
  const workspaceId = requireWs();
  const row = await insertRow({ workspaceId, filename: cleanName(opts.filename, 'import'), mime: 'application/octet-stream', size: 0, stored: `pending-${crypto.randomUUID()}`, status: 'downloading', source: 'url', sourceUrl: url, keep: !!opts.keep });
  await enqueue('media.import', { mediaId: row.id, filename: opts.filename ?? null }, { maxAttempts: 1, dedupeKey: `media.import:${row.id}` });
  return row;
}

registerJob('media.import', async ({ mediaId, filename }) => {
  const [r] = await sql<MediaRow[]>`SELECT * FROM media_files WHERE id = ${mediaId}`;
  if (!r || r.status !== 'downloading') return;
  await fs.mkdir(tmpDir(), { recursive: true });
  const tmp = path.join(tmpDir(), `dl-${crypto.randomUUID()}`);
  try {
    await ensureSpace(0);
    const d = await downloadToFile(r.source_url!, tmp, maxBytes());
    const mime = d.mime && d.mime !== 'text/html' ? d.mime : null;
    if (!mime || !ALLOWED_MIME[mime]) {
      await fs.rm(tmp, { force: true });
      if (d.mime === 'image/heic' || d.mime === 'image/avif') throw new HttpError(415, 'HEIC/AVIF photos can\'t be posted. Export the photo as JPEG and upload that.');
      throw new HttpError(415, `The link gave a file igauto can't post (${d.headerMime ?? 'unknown type'}). Photos: JPEG, PNG, WebP. Videos: MP4, MOV.`);
    }
    const stored = `${crypto.randomUUID()}${extFor(mime)}`;
    await fs.rename(tmp, path.join(config.uploadDir, stored));
    const name = cleanName(filename ?? d.filename, `import${extFor(mime)}`);
    const needsPrep = mime.startsWith('image/') || mime.startsWith('video/');
    await sql`UPDATE media_files SET stored_name = ${stored}, mime = ${mime}, size = ${d.bytes}, filename = ${name},
      status = ${needsPrep ? 'processing' : 'ready'}, ready_at = ${needsPrep ? null : new Date()}, updated_at = now() WHERE id = ${r.id}`;
    if (needsPrep) await enqueue('media.prepare', { mediaId: r.id }, { maxAttempts: 2, dedupeKey: `media.prepare:${r.id}` });
  } catch (err) {
    await fs.rm(tmp, { force: true });
    logger.warn({ mediaId, err: (err as Error)?.message }, 'media import failed');
    await failRow(r.id, err);
  }
});

// ------------------------------------------------------------ base64 upload through MCP (one go or chunks)

export async function uploadBase64(a: { filename: string; content_base64: string; mime_type?: string; upload_id?: string; offset?: number; final?: boolean; keep?: boolean }) {
  const workspaceId = requireWs();
  const b64 = a.content_base64.replace(/^data:[^;,]+;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64)) throw new HttpError(400, 'content_base64 is not valid base64');
  const buf = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!buf.length) throw new HttpError(400, 'content_base64 is empty');
  if (buf.length > MAX_CHUNK) throw new HttpError(413, `One call can carry up to ${MAX_CHUNK / MB} MB of file data. Send the file in chunks (final=false, then upload_id + offset), or use create_upload_link / import_media_from_url for big videos.`);
  const final = a.final !== false;
  let session: any;
  if (a.upload_id) {
    if (!UUID.test(a.upload_id)) throw new HttpError(400, 'Invalid upload_id');
    [session] = await sql`SELECT * FROM media_upload_sessions WHERE id = ${a.upload_id} AND workspace_id = ${workspaceId} AND kind = 'chunks'`;
    if (!session) throw new HttpError(404, 'Upload not found (it expires 1 hour after the last chunk)');
    if (session.media_id) throw new HttpError(409, 'This upload is already finished');
    if (a.offset !== undefined && a.offset !== Number(session.bytes)) {
      throw new HttpError(409, `Wrong offset: the server has ${session.bytes} bytes of this upload, so send the chunk that starts at offset ${session.bytes}`);
    }
  } else {
    if (a.offset) throw new HttpError(400, 'offset needs an upload_id');
    if (final) {
      // whole file in one call
      await ensureSpace(buf.length);
      const tmp = path.join(tmpDir(), `b64-${crypto.randomUUID()}`);
      await fs.writeFile(tmp, buf);
      return adoptTempFile(tmp, { workspaceId, filename: cleanName(a.filename, 'upload'), mimeHint: a.mime_type, source: 'mcp', keep: !!a.keep });
    }
    [session] = await sql`INSERT INTO media_upload_sessions (workspace_id, kind, filename, mime, keep, expires_at)
      VALUES (${workspaceId}, 'chunks', ${cleanName(a.filename, 'upload')}, ${a.mime_type ?? null}, ${!!a.keep}, now() + interval '1 hour') RETURNING *`;
  }
  const total = Number(session.bytes) + buf.length;
  if (total > maxBytes()) throw new HttpError(413, `The file would be larger than the ${config.maxMediaMb} MB limit`);
  await ensureSpace(buf.length);
  const part = path.join(tmpDir(), `chunks-${session.id}`);
  await fs.appendFile(part, buf);
  await sql`UPDATE media_upload_sessions SET bytes = ${total}, expires_at = now() + interval '1 hour' WHERE id = ${session.id}`;
  if (!final) return { upload_id: session.id, received_bytes: total, next_offset: total, done: false, next_step: 'Send the next chunk with this upload_id and offset; set final=true on the last one.' };
  const row = await adoptTempFile(part, { workspaceId, filename: session.filename, mimeHint: session.mime, source: 'mcp', keep: session.keep });
  await sql`UPDATE media_upload_sessions SET media_id = ${row.id}, expires_at = now() + interval '1 hour' WHERE id = ${session.id}`;
  return row;
}

// ------------------------------------------------------------ one-time upload links (PUT the raw file)

const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

export async function createUploadLink(a: { filename?: string; mime_type?: string; keep?: boolean; expires_minutes?: number }) {
  const workspaceId = requireWs();
  const minutes = Math.min(Math.max(a.expires_minutes ?? 60, 5), 24 * 60);
  const token = crypto.randomBytes(32).toString('base64url');
  const [s] = await sql`INSERT INTO media_upload_sessions (workspace_id, kind, token_hash, filename, mime, keep, expires_at)
    VALUES (${workspaceId}, 'link', ${hashToken(token)}, ${cleanName(a.filename, 'upload')}, ${a.mime_type ?? null}, ${!!a.keep}, now() + ${minutes + ' minutes'}::interval)
    RETURNING id, expires_at`;
  const url = `${config.publicUrl}/upload/${token}`;
  return {
    upload_url: url,
    upload_id: s!.id,
    expires_at: s!.expires_at,
    max_mb: config.maxMediaMb,
    how: 'Send the file as the raw request body with PUT (or POST) to upload_url. The answer is the media (id, status). The link works once.',
    curl: `curl -T ./video.mp4 "${url}"`,
  };
}

export async function linkStatus(token: string) {
  const [s] = await sql`SELECT * FROM media_upload_sessions WHERE token_hash = ${hashToken(token)} AND kind = 'link'`;
  if (!s) throw new HttpError(404, 'Upload link not found');
  if (!s.media_id) return { status: new Date(s.expires_at) < new Date() ? 'expired' : 'waiting_for_file', expires_at: s.expires_at };
  const [r] = await sql<MediaRow[]>`SELECT * FROM media_files WHERE id = ${s.media_id}`;
  return r ? present(r) : { status: 'deleted' };
}

/** Receive the body of a PUT/POST to an upload link */
export async function receiveLinkUpload(token: string, body: Readable, contentType: string | undefined, contentLength: number | undefined) {
  const [s] = await sql`SELECT * FROM media_upload_sessions WHERE token_hash = ${hashToken(token)} AND kind = 'link'`;
  if (!s) throw new HttpError(404, 'Upload link not found');
  if (s.media_id || Number(s.bytes) > 0) throw new HttpError(410, 'This upload link was already used. Ask for a new one.');
  if (new Date(s.expires_at) < new Date()) throw new HttpError(410, 'This upload link has expired. Ask for a new one.');
  if (contentLength && contentLength > maxBytes()) throw new HttpError(413, `The file is larger than the ${config.maxMediaMb} MB limit`);
  // claim the link so two uploads can't race
  const claimed = await sql`UPDATE media_upload_sessions SET bytes = 1 WHERE id = ${s.id} AND bytes = 0 AND media_id IS NULL RETURNING id`;
  if (!claimed.length) throw new HttpError(410, 'This upload link was already used. Ask for a new one.');
  try {
    await ensureSpace(contentLength ?? 0);
    const tmp = path.join(tmpDir(), `link-${s.id}`);
    let bytes = 0;
    const out = createWriteStream(tmp);
    try {
      for await (const chunk of body) {
        bytes += chunk.length;
        if (bytes > maxBytes()) throw new HttpError(413, `The file is larger than the ${config.maxMediaMb} MB limit`);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy();
      await fs.rm(tmp, { force: true });
      throw err;
    }
    if (!bytes) {
      await fs.rm(tmp, { force: true });
      throw new HttpError(400, 'The request body was empty: send the file itself as the body (curl -T file URL)');
    }
    if (contentLength && bytes !== contentLength) {
      await fs.rm(tmp, { force: true });
      throw new HttpError(400, `Upload incomplete: got ${bytes} of ${contentLength} bytes`);
    }
    const row = await adoptTempFile(tmp, { workspaceId: s.workspace_id, filename: s.filename, mimeHint: s.mime ?? contentType, source: 'link', keep: s.keep });
    await sql`UPDATE media_upload_sessions SET bytes = ${bytes}, media_id = ${row.id} WHERE id = ${s.id}`;
    return row;
  } catch (err) {
    // let the link be used again after a failed attempt
    await sql`UPDATE media_upload_sessions SET bytes = 0 WHERE id = ${s.id} AND media_id IS NULL`;
    throw err;
  }
}

// ------------------------------------------------------------ posts

function ownStoredName(url: string): string | null {
  const prefix = `${config.publicUrl}/media/`;
  if (!url.startsWith(prefix)) return null;
  const name = url.slice(prefix.length).split(/[?#]/)[0]!;
  return /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith('.') ? name : null;
}

const kindFor = (postType: string, count: number): PostKind =>
  postType === 'carousel' || count > 1 ? 'carousel_item' : (postType as PostKind);

/**
 * Turn the media a post was given (media ids, igauto /media URLs, Google Drive / Dropbox links, other public URLs)
 * into what the post stores: media_urls + media_ids (null for outside URLs). Drive and Dropbox links are imported.
 * Ready media is checked against Instagram's rules for the post type now; media still being processed is checked at publish time.
 */
export async function resolvePostMedia(refs: string[], postType: string) {
  const urls: string[] = [];
  const ids: (string | null)[] = [];
  const kind = kindFor(postType, refs.length);
  for (const [i, raw] of refs.entries()) {
    const ref = raw.trim();
    let row: MediaRow | null = null;
    if (UUID.test(ref)) row = await getMediaRow(ref);
    else if (ownStoredName(ref)) {
      const [r] = await sql<MediaRow[]>`SELECT * FROM media_files WHERE stored_name = ${ownStoredName(ref)} AND ${inWs('workspace_id')}`;
      row = r ?? null;
    } else if (/^https?:\/\//i.test(ref) && needsImport(ref)) {
      const started = await startImport(ref);
      row = await waitForMedia(started.id, 25);
    } else if (/^https?:\/\//i.test(ref)) {
      urls.push(ref);
      ids.push(null);
      continue;
    } else {
      throw new HttpError(400, `Media ${i + 1} is neither a media id nor a URL: ${ref.slice(0, 80)}`);
    }
    if (!row) {
      // an igauto /media URL with no record (e.g. other workspace or deleted): keep it as a plain URL
      urls.push(ref);
      ids.push(null);
      continue;
    }
    if (row.status === 'error') throw new HttpError(422, `Media ${i + 1}: ${row.error}`);
    if (row.status === 'ready') {
      const errs = checkForPost(row.probe, row.mime, kind);
      if (errs.length) throw new HttpError(422, `Media ${i + 1} (${row.filename}) can't be used for this post: ${errs.join('; ')}`);
    }
    urls.push(row.status === 'ready' ? mediaUrl(row.stored_name) : `${config.publicUrl}/media/pending/${row.id}`);
    ids.push(row.id);
  }
  return { urls, ids: ids.some(Boolean) ? ids : null };
}

/** At publish time: the final public URLs, waiting (RetryLater) while media is still processing. */
export async function mediaUrlsForPublish(post: { media_urls: string[]; media_ids: (string | null)[] | null; post_type: string; scheduled_at: Date; created_at: Date }) {
  if (!post.media_ids?.some(Boolean)) return { urls: post.media_urls as string[], changed: false };
  const kind = kindFor(post.post_type, post.media_urls.length);
  const urls: string[] = [];
  for (const [i, id] of post.media_ids.entries()) {
    if (!id) {
      urls.push(post.media_urls[i]!);
      continue;
    }
    const [r] = await sql<MediaRow[]>`SELECT * FROM media_files WHERE id = ${id}`;
    if (!r) throw new MediaProblem(`Media ${i + 1} was deleted before the post was published. Upload it again and reschedule.`);
    if (r.status === 'error') throw new MediaProblem(`Media ${i + 1}: ${r.error}`);
    if (r.status !== 'ready') {
      const since = Math.max(new Date(post.scheduled_at).getTime(), new Date(post.created_at).getTime());
      if (Date.now() - since > 90 * 60_000) throw new MediaProblem(`Media ${i + 1} was still not ready after 90 minutes (${r.status})`);
      throw new RetryLater(`media ${id} is ${r.status}`, 10_000);
    }
    const errs = checkForPost(r.probe, r.mime, kind);
    if (errs.length) throw new MediaProblem(`Media ${i + 1} (${r.filename}) can't be used for this post: ${errs.join('; ')}`);
    urls.push(mediaUrl(r.stored_name));
  }
  return { urls, changed: urls.some((u, i) => u !== post.media_urls[i]) };
}

/** A media problem that retrying won't fix: the post fails at once with this message. */
export class MediaProblem extends Error {
  final = true;
}

// ------------------------------------------------------------ cleanup

registerJob('media.cleanup', async () => {
  try {
    // posting media nobody needs any more
    // Instagram and TikTok posts that use posting media (TikTok "processing" = TikTok is still downloading it)
    const old = await sql<{ id: string; stored_name: string }[]>`
      WITH uses AS (
        SELECT media_ids, status, updated_at FROM scheduled_posts WHERE media_ids IS NOT NULL
        UNION ALL
        SELECT media_ids, CASE status WHEN 'processing' THEN 'publishing' WHEN 'sent_to_inbox' THEN 'published' ELSE status END, updated_at
        FROM tiktok_posts WHERE media_ids IS NOT NULL
        UNION ALL
        -- YouTube: "waiting" = uploaded and scheduled on YouTube (YouTube has its copy); the thumbnail is set right after upload
        SELECT media_ids || CASE WHEN thumbnail_media_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[thumbnail_media_id] END,
          CASE WHEN status = 'uploading' OR (status IN ('waiting', 'published') AND thumbnail_status = 'pending') THEN 'publishing'
               WHEN status = 'waiting' THEN 'published' ELSE status END, updated_at
        FROM youtube_posts WHERE media_ids IS NOT NULL OR thumbnail_media_id IS NOT NULL
      )
      SELECT m.id, m.stored_name FROM media_files m
      WHERE m.auto_delete
        AND NOT EXISTS (SELECT 1 FROM uses p WHERE m.id = ANY(p.media_ids) AND p.status IN ('scheduled', 'publishing'))
        AND (
          m.created_at < now() - ${config.mediaKeepUnusedDays + ' days'}::interval
          OR (EXISTS (SELECT 1 FROM uses p WHERE m.id = ANY(p.media_ids) AND p.status = 'published')
              AND NOT EXISTS (SELECT 1 FROM uses p WHERE m.id = ANY(p.media_ids)
                AND (p.status NOT IN ('published', 'cancelled', 'failed') OR p.updated_at > now() - ${config.mediaKeepAfterPublishHours + ' hours'}::interval)))
        )
      LIMIT 500`;
    for (const m of old) {
      await sql`DELETE FROM media_files WHERE id = ${m.id}`;
      if (!m.stored_name.startsWith('pending-')) await fs.rm(path.join(config.uploadDir, path.basename(m.stored_name)), { force: true });
    }
    if (old.length) logger.info({ count: old.length }, 'deleted posting media that is no longer needed');
    // downloads or conversions that never finished (e.g. the server restarted)
    await sql`UPDATE media_files SET status = 'error', error = 'Download or processing stopped (server restart?). Import or upload again.', updated_at = now()
      WHERE status IN ('downloading', 'processing') AND updated_at < now() - interval '2 hours'`;
    // expired upload sessions and leftover temp files
    const gone = await sql<{ id: string; kind: string }[]>`DELETE FROM media_upload_sessions WHERE expires_at < now() - interval '1 hour' RETURNING id, kind`;
    for (const g of gone) await fs.rm(path.join(tmpDir(), `${g.kind === 'link' ? 'link' : 'chunks'}-${g.id}`), { force: true });
    try {
      for (const f of await fs.readdir(tmpDir())) {
        const p = path.join(tmpDir(), f);
        const st = await fs.stat(p);
        if (Date.now() - st.mtimeMs > 3 * 3600_000) await fs.rm(p, { force: true });
      }
    } catch {}
  } finally {
    await enqueue('media.cleanup', {}, { delayMs: 3600_000, dedupeKey: 'media.cleanup' });
  }
});

