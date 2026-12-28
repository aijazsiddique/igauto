import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sql } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../util/errors.js';
import { accountInWs, inWs, requireWs } from '../context.js';
import { IgAccountRow, clientFor, getAccount, handleGraphError } from './accounts.js';

export const ALLOWED_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
};

export function mediaUrl(storedName: string) {
  return `${config.publicUrl}/media/${storedName}`;
}

export async function saveUpload(filename: string, mime: string, data: Buffer) {
  const ext = ALLOWED_MIME[mime];
  if (!ext) throw new HttpError(415, `File type ${mime} is not allowed`);
  await fs.mkdir(config.uploadDir, { recursive: true });
  const stored = `${crypto.randomUUID()}${ext}`;
  await fs.writeFile(path.join(config.uploadDir, stored), data);
  const [row] = await sql`
    INSERT INTO media_files (workspace_id, filename, stored_name, mime, size) VALUES (${requireWs()}, ${filename.slice(0, 200)}, ${stored}, ${mime}, ${data.length})
    RETURNING *`;
  return { ...row, url: mediaUrl(stored) };
}

export async function listUploads() {
  const rows = await sql`SELECT * FROM media_files WHERE ${inWs('workspace_id')} ORDER BY created_at DESC LIMIT 500`;
  return rows.map((r: any) => ({ ...r, url: mediaUrl(r.stored_name) }));
}

export async function deleteUpload(id: string) {
  const [row] = await sql<{ stored_name: string }[]>`DELETE FROM media_files WHERE id = ${id} AND ${inWs('workspace_id')} RETURNING stored_name`;
  if (row) await fs.rm(path.join(config.uploadDir, path.basename(row.stored_name)), { force: true });
}

// ---- Instagram media & comment moderation ----

async function withAccount<T>(accountId: string, fn: (a: IgAccountRow) => Promise<T>): Promise<T> {
  const a = await getAccount(accountId);
  try {
    return await fn(a);
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
}

export function listIgMedia(accountId: string, limit = 25, after?: string) {
  return withAccount(accountId, (a) => clientFor(a).listMedia(limit, after));
}

export function listIgComments(accountId: string, mediaId: string, limit = 50, after?: string) {
  return withAccount(accountId, (a) => clientFor(a).listComments(mediaId, limit, after));
}

export function replyComment(accountId: string, commentId: string, message: string) {
  return withAccount(accountId, async (a) => {
    const r = await clientFor(a).replyToComment(commentId, message);
    await sql`UPDATE comments SET replied = true WHERE id = ${commentId} AND account_id = ${a.id}`;
    return r;
  });
}

export function hideComment(accountId: string, commentId: string, hide: boolean) {
  return withAccount(accountId, async (a) => {
    const r = await clientFor(a).hideComment(commentId, hide);
    await sql`UPDATE comments SET hidden = ${hide} WHERE id = ${commentId} AND account_id = ${a.id}`;
    return r;
  });
}

export function deleteComment(accountId: string, commentId: string) {
  return withAccount(accountId, async (a) => {
    const r = await clientFor(a).deleteComment(commentId);
    await sql`DELETE FROM comments WHERE id = ${commentId} AND account_id = ${a.id}`;
    return r;
  });
}

export async function recentComments(opts: { accountId?: string; limit?: number }) {
  return sql`
    SELECT cm.*, a.username AS account_username FROM comments cm JOIN ig_accounts a ON a.id = cm.account_id
    WHERE (${opts.accountId ?? null}::uuid IS NULL OR cm.account_id = ${opts.accountId ?? null}::uuid)
      AND ${accountInWs('cm.account_id')}
    ORDER BY cm.created_at DESC LIMIT ${Math.min(opts.limit ?? 100, 500)}`;
}
