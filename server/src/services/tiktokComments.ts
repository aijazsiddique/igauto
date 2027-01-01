import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { inWs, requireWs } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import { TikTokError, explainTikTokError } from '../tiktokApi.js';
import { TikTokAccountRow, callTikTok, getTikTokAccount, withTikTok } from './tiktok.js';

/**
 * TikTok comments on the connected accounts' own posts: a comment inbox, replies and moderation, and comment auto-replies
 * (keyword -> public reply). TikTok's API has no DMs for this, so an auto-reply is always a public reply under the comment.
 * New comments arrive through the comment.update webhook, with polling of recent posts every 10 minutes as a backup.
 */

export interface TikTokCommentInput {
  comment_id: string;
  video_id: string;
  parent_comment_id?: string | null;
  user_id?: string | null;
  username?: string | null;
  display_name?: string | null;
  text?: string | null;
  likes?: number | null;
  replies?: number | null;
  status?: string | null;
  owner?: boolean;
  created_at?: Date | null;
}

function fromApi(c: any, videoId: string): TikTokCommentInput {
  const created = c.create_time ? new Date(Number(c.create_time) * (Number(c.create_time) > 1e12 ? 1 : 1000)) : null;
  return {
    comment_id: String(c.comment_id),
    video_id: String(c.video_id ?? videoId),
    parent_comment_id: c.parent_comment_id && String(c.parent_comment_id) !== String(c.comment_id) && String(c.parent_comment_id) !== '0' ? String(c.parent_comment_id) : null,
    user_id: c.user_id ? String(c.user_id) : null,
    username: c.username ?? c.unique_identifier ?? null,
    display_name: c.display_name ?? null,
    text: c.text ?? null,
    likes: c.likes ?? null,
    replies: c.replies ?? null,
    status: c.status ?? null,
    owner: !!c.owner,
    created_at: created && !Number.isNaN(created.getTime()) ? created : null,
  };
}

/** Save a comment; returns true when igauto had not seen it before. */
export async function saveComment(a: TikTokAccountRow, c: TikTokCommentInput): Promise<boolean> {
  const owner = c.owner || (!!c.username && !!a.username && c.username.toLowerCase() === a.username.toLowerCase());
  const rows = await sql<{ inserted: boolean }[]>`
    INSERT INTO tiktok_comments (account_id, comment_id, video_id, parent_comment_id, user_id, username, display_name, text, likes, replies, status, owner, created_at)
    VALUES (${a.id}, ${c.comment_id}, ${c.video_id}, ${c.parent_comment_id ?? null}, ${c.user_id ?? null}, ${c.username ?? null}, ${c.display_name ?? null},
      ${c.text ?? null}, ${c.likes ?? null}, ${c.replies ?? null}, ${c.status ?? null}, ${owner}, ${c.created_at ?? new Date()})
    ON CONFLICT (account_id, comment_id) DO UPDATE SET
      text = COALESCE(EXCLUDED.text, tiktok_comments.text), username = COALESCE(EXCLUDED.username, tiktok_comments.username),
      display_name = COALESCE(EXCLUDED.display_name, tiktok_comments.display_name), user_id = COALESCE(EXCLUDED.user_id, tiktok_comments.user_id),
      likes = COALESCE(EXCLUDED.likes, tiktok_comments.likes), replies = COALESCE(EXCLUDED.replies, tiktok_comments.replies),
      status = COALESCE(EXCLUDED.status, tiktok_comments.status)
    RETURNING (xmax = 0) AS inserted`;
  return !!rows[0]?.inserted;
}

// ---------------------------------------------------------------- inbox and moderation

export async function listRecentComments(opts: { accountId?: string; videoId?: string; limit?: number; unanswered?: boolean } = {}) {
  return sql`
    SELECT c.*, a.username AS account_username, v.caption AS video_caption, v.share_url AS video_url, v.thumbnail_url AS video_thumbnail
    FROM tiktok_comments c JOIN tiktok_accounts a ON a.id = c.account_id
    LEFT JOIN tiktok_videos v ON v.account_id = c.account_id AND v.item_id = c.video_id
    WHERE ${inWs('a.workspace_id')}
      AND (${opts.accountId ?? null}::uuid IS NULL OR c.account_id = ${opts.accountId ?? null}::uuid)
      AND (${opts.videoId ?? null}::text IS NULL OR c.video_id = ${opts.videoId ?? null})
      AND (${!!opts.unanswered} = false OR (c.replied_at IS NULL AND NOT c.owner))
    ORDER BY c.created_at DESC NULLS LAST LIMIT ${Math.min(Math.max(opts.limit ?? 100, 1), 500)}`;
}

/** Read comments of one post from TikTok (and save them) */
export async function fetchVideoComments(accountId: string, videoId: string, opts: { limit?: number; includeReplies?: boolean } = {}) {
  const a = await getTikTokAccount(accountId);
  const out: TikTokCommentInput[] = [];
  let cursor: number | undefined;
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 300);
  while (out.length < limit) {
    const d: any = await callTikTok(a, (c) => c.listComments(videoId, { cursor, max_count: 30, include_replies: opts.includeReplies }));
    for (const raw of d.comments ?? []) {
      const c = fromApi(raw, videoId);
      out.push(c);
      await ingestComment(a, c);
      for (const r of raw.reply_list ?? []) {
        const rc = fromApi({ ...r, parent_comment_id: r.parent_comment_id ?? raw.comment_id }, videoId);
        await saveComment(a, rc);
      }
    }
    if (!d.has_more || !(d.comments ?? []).length) break;
    cursor = d.cursor;
  }
  return out.slice(0, limit);
}

async function commentRow(accountId: string, commentId: string) {
  const [c] = await sql<{ video_id: string; comment_id: string }[]>`SELECT video_id, comment_id FROM tiktok_comments WHERE account_id = ${accountId} AND comment_id = ${commentId}`;
  return c;
}

export async function replyToComment(accountId: string, commentId: string, text: string, videoId?: string) {
  const a = await getTikTokAccount(accountId);
  const t = String(text ?? '').trim();
  if (!t) throw new HttpError(400, 'Write the reply');
  if (t.length > 1200) throw new HttpError(400, 'TikTok replies can be up to 1,200 characters');
  const vid = videoId ?? (await commentRow(a.id, commentId))?.video_id;
  if (!vid) throw new HttpError(400, 'Give the post (video_id) of this comment');
  const d: any = await callTikTok(a, (c) => c.replyToComment(vid, commentId, t));
  await sql`UPDATE tiktok_comments SET replied_at = now(), reply_text = ${t} WHERE account_id = ${a.id} AND comment_id = ${commentId}`;
  if (d.comment_id) await saveComment(a, { comment_id: String(d.comment_id), video_id: vid, parent_comment_id: commentId, text: t, owner: true, username: a.username });
  return { ok: true, comment_id: d.comment_id ? String(d.comment_id) : null };
}

export async function commentOnPost(accountId: string, videoId: string, text: string) {
  const a = await getTikTokAccount(accountId);
  const t = String(text ?? '').trim();
  if (!t || t.length > 1200) throw new HttpError(400, 'A TikTok comment needs 1 to 1,200 characters');
  const d: any = await callTikTok(a, (c) => c.createComment(videoId, t));
  return { ok: true, comment_id: d.comment_id ? String(d.comment_id) : null };
}

export async function moderateComment(accountId: string, commentId: string, action: 'hide' | 'unhide' | 'delete' | 'like' | 'unlike', videoId?: string) {
  const a = await getTikTokAccount(accountId);
  const vid = videoId ?? (await commentRow(a.id, commentId))?.video_id;
  if ((action === 'hide' || action === 'unhide') && !vid) throw new HttpError(400, 'Give the post (video_id) of this comment');
  if (action === 'delete') {
    const [row] = await sql<{ owner: boolean }[]>`SELECT owner FROM tiktok_comments WHERE account_id = ${a.id} AND comment_id = ${commentId}`;
    if (row && !row.owner) throw new HttpError(400, "TikTok only lets an account delete its own comments. Hide other people's comments instead.");
  }
  await callTikTok(a, (c) => {
    if (action === 'hide' || action === 'unhide') return c.hideComment(vid!, commentId, action === 'hide' ? 'HIDE' : 'UNHIDE');
    if (action === 'like' || action === 'unlike') return c.likeComment(commentId, action === 'like' ? 'LIKE' : 'UNLIKE');
    return c.deleteComment(commentId);
  });
  if (action === 'delete') await sql`DELETE FROM tiktok_comments WHERE account_id = ${a.id} AND comment_id = ${commentId}`;
  else if (action === 'hide' || action === 'unhide') await sql`UPDATE tiktok_comments SET status = ${action === 'hide' ? 'HIDDEN' : 'PUBLIC'} WHERE account_id = ${a.id} AND comment_id = ${commentId}`;
  return { ok: true };
}

// ---------------------------------------------------------------- auto-replies

export const automationInput = z.object({
  name: z.string().trim().min(1).max(80),
  account_id: z.string().uuid().nullable().optional(),
  match_type: z.enum(['contains', 'exact', 'any']).default('contains'),
  keywords: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  video_ids: z.array(z.string().trim().regex(/^\d{5,25}$/, 'TikTok post ids are numbers')).max(50).default([]),
  replies: z.array(z.string().trim().min(1).max(1200)).min(1).max(10),
  like_comment: z.boolean().default(false),
  hide_comment: z.boolean().default(false),
  once_per_user: z.boolean().default(true),
  active: z.boolean().default(true),
});

export async function listAutomations(accountId?: string) {
  return sql`
    SELECT t.*, a.username AS account_username FROM tiktok_automations t LEFT JOIN tiktok_accounts a ON a.id = t.account_id
    WHERE ${inWs('t.workspace_id')} AND (${accountId ?? null}::uuid IS NULL OR t.account_id IS NULL OR t.account_id = ${accountId ?? null}::uuid)
    ORDER BY t.created_at DESC`;
}

export async function getAutomation(id: string) {
  const [r] = await sql`SELECT * FROM tiktok_automations WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'TikTok auto-reply not found');
  const runs = await sql`SELECT * FROM tiktok_automation_runs WHERE automation_id = ${id} ORDER BY created_at DESC LIMIT 50`;
  return { ...r, recent_runs: runs };
}

function validate(i: z.infer<typeof automationInput>) {
  if (i.match_type !== 'any' && !i.keywords.length) throw new HttpError(400, 'Add at least one keyword, or choose "any comment"');
  const same = i.replies.length === 1 ? ' Add a few different replies: TikTok may hide replies that are all the same as spam.' : '';
  return same;
}

export async function createAutomation(raw: unknown) {
  const p = automationInput.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid auto-reply', p.error.issues.slice(0, 10));
  const i = p.data;
  const note = validate(i);
  if (i.account_id) await getTikTokAccount(i.account_id);
  const [row] = await sql`
    INSERT INTO tiktok_automations (workspace_id, account_id, name, match_type, keywords, video_ids, replies, like_comment, hide_comment, once_per_user, active)
    VALUES (${requireWs()}, ${i.account_id ?? null}, ${i.name}, ${i.match_type}, ${i.keywords.map((k) => k.toLowerCase())}, ${i.video_ids}, ${i.replies},
      ${i.like_comment}, ${i.hide_comment}, ${i.once_per_user}, ${i.active})
    RETURNING *`;
  return { ...row, note: note || undefined };
}

export async function updateAutomation(id: string, raw: unknown) {
  const cur: any = await getAutomation(id);
  const p = automationInput.partial().safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid auto-reply', p.error.issues.slice(0, 10));
  const merged = { ...cur, ...Object.fromEntries(Object.entries(p.data).filter(([, v]) => v !== undefined)) } as any;
  validate(merged);
  if (merged.account_id) await getTikTokAccount(merged.account_id);
  const [row] = await sql`
    UPDATE tiktok_automations SET name = ${merged.name}, account_id = ${merged.account_id ?? null}, match_type = ${merged.match_type},
      keywords = ${merged.keywords.map((k: string) => k.toLowerCase())}, video_ids = ${merged.video_ids}, replies = ${merged.replies},
      like_comment = ${merged.like_comment}, hide_comment = ${merged.hide_comment}, once_per_user = ${merged.once_per_user}, active = ${merged.active}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  return row;
}

export async function deleteAutomation(id: string) {
  await getAutomation(id);
  await sql`DELETE FROM tiktok_automations WHERE id = ${id}`;
  return { ok: true };
}

export function matches(auto: { match_type: string; keywords: string[] }, text: string): boolean {
  const t = ` ${text.toLowerCase().replace(/\s+/g, ' ').trim()} `;
  if (auto.match_type === 'any') return true;
  if (auto.match_type === 'exact') return auto.keywords.some((k) => t.trim() === k.trim() || t.trim().replace(/[!.?]+$/, '') === k.trim());
  return auto.keywords.some((k) => {
    const kw = k.trim();
    // whole word for short plain keywords, substring otherwise (emoji, phrases)
    if (/^[\p{L}\p{N}]+$/u.test(kw)) return new RegExp(`(^|[^\\p{L}\\p{N}])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(t);
    return t.includes(kw);
  });
}

function fill(template: string, c: { username?: string | null; display_name?: string | null }) {
  const name = c.display_name || c.username || 'there';
  return template.replace(/\{\{\s*username\s*\}\}|\{username\}/g, c.username ? `@${c.username}` : '').replace(/\{\{\s*name\s*\}\}|\{name\}/g, name).trim();
}

/** Run auto-replies for a newly seen comment */
export async function runAutomations(a: TikTokAccountRow, c: TikTokCommentInput) {
  if (!a.automation_enabled || a.status !== 'active') return 0;
  const owner = c.owner || (!!c.username && c.username.toLowerCase() === a.username.toLowerCase());
  if (owner || c.parent_comment_id || !c.text) return 0;
  if (c.status && !/public/i.test(c.status)) return 0;
  const autos = await sql<any[]>`
    SELECT * FROM tiktok_automations WHERE workspace_id = ${a.workspace_id} AND active AND (account_id IS NULL OR account_id = ${a.id}) ORDER BY created_at`;
  let fired = 0;
  for (const auto of autos) {
    // only comments made after the auto-reply was set up
    if (c.created_at && new Date(c.created_at).getTime() < new Date(auto.created_at).getTime() - 60_000) continue;
    if (auto.video_ids.length && !auto.video_ids.includes(c.video_id)) continue;
    if (!matches(auto, c.text)) continue;
    if (auto.once_per_user && c.user_id) {
      const [seen] = await sql`SELECT 1 FROM tiktok_automation_runs WHERE automation_id = ${auto.id} AND user_id = ${c.user_id} AND status = 'replied' LIMIT 1`;
      if (seen) continue;
    }
    // claim: the webhook and the poller can see the same comment
    const claimed = await sql`
      INSERT INTO tiktok_automation_runs (automation_id, account_id, comment_id, video_id, user_id, username, status)
      VALUES (${auto.id}, ${a.id}, ${c.comment_id}, ${c.video_id}, ${c.user_id ?? null}, ${c.username ?? null}, 'pending')
      ON CONFLICT (automation_id, comment_id) DO NOTHING RETURNING id`;
    if (!claimed.length) continue;
    const reply = fill(auto.replies[Math.floor(Math.random() * auto.replies.length)], c);
    try {
      const d: any = await withTikTok(a, (cl) => cl.replyToComment(c.video_id, c.comment_id, reply));
      if (auto.like_comment) await withTikTok(a, (cl) => cl.likeComment(c.comment_id, 'LIKE')).catch(() => {});
      if (auto.hide_comment) await withTikTok(a, (cl) => cl.hideComment(c.video_id, c.comment_id, 'HIDE')).catch(() => {});
      await sql`UPDATE tiktok_automation_runs SET status = 'replied', reply_text = ${reply}, reply_comment_id = ${d.comment_id ? String(d.comment_id) : null} WHERE id = ${claimed[0]!.id}`;
      await sql`UPDATE tiktok_automations SET fired_count = fired_count + 1, last_fired_at = now() WHERE id = ${auto.id}`;
      await sql`UPDATE tiktok_comments SET replied_at = now(), reply_text = ${reply} WHERE account_id = ${a.id} AND comment_id = ${c.comment_id}`;
      await emit({ type: 'tiktok.comment_replied', workspaceId: a.workspace_id, data: { automation_id: auto.id, account: a.username, comment_id: c.comment_id, video_id: c.video_id, username: c.username, reply } });
      fired++;
      break; // one reply per comment
    } catch (err) {
      const msg = explainTikTokError(err);
      await sql`UPDATE tiktok_automation_runs SET status = 'failed', error = ${msg.slice(0, 500)} WHERE id = ${claimed[0]!.id}`;
      logger.warn({ automationId: auto.id, err: msg }, 'tiktok auto-reply failed');
      if (err instanceof TikTokError && (err.isAuthError || err.isRateLimit)) break;
    }
  }
  await sql`UPDATE tiktok_comments SET handled = true WHERE account_id = ${a.id} AND comment_id = ${c.comment_id}`;
  return fired;
}

/** A new comment from any source: save it, then run auto-replies when it is new */
export async function ingestComment(a: TikTokAccountRow, c: TikTokCommentInput) {
  const isNew = await saveComment(a, c);
  if (isNew) {
    await emit({ type: 'tiktok.comment', workspaceId: a.workspace_id, data: { account: a.username, comment_id: c.comment_id, video_id: c.video_id, username: c.username, text: c.text } });
    await runAutomations(a, c);
  }
  return isNew;
}

/** comment.update webhook */
export async function handleCommentEvent(openId: string, content: any) {
  const [a] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE open_id = ${openId}`;
  if (!a) return;
  const commentId = String(content?.comment_id ?? '');
  if (!commentId) return;
  const action = String(content.comment_action ?? '');
  if (action === 'delete') {
    await sql`DELETE FROM tiktok_comments WHERE account_id = ${a.id} AND comment_id = ${commentId}`;
    return;
  }
  if (action === 'set_to_hidden' || action === 'set_to_public' || action === 'set_to_friends_only') {
    await sql`UPDATE tiktok_comments SET status = ${action === 'set_to_public' ? 'PUBLIC' : action === 'set_to_hidden' ? 'HIDDEN' : 'FRIENDS_ONLY'} WHERE account_id = ${a.id} AND comment_id = ${commentId}`;
    if (action !== 'set_to_public') return;
  }
  const ts = Number(content.timestamp);
  await ingestComment(a, {
    comment_id: commentId,
    video_id: String(content.video_id ?? ''),
    parent_comment_id: content.comment_type === 'reply' && content.parent_comment_id ? String(content.parent_comment_id) : null,
    username: content.unique_identifier ?? null,
    text: content.text ?? null,
    status: 'PUBLIC',
    created_at: Number.isFinite(ts) && ts > 0 ? new Date(ts > 1e12 ? ts : ts * 1000) : new Date(),
  });
}

/** Backup for missed webhooks: newest comments on the most recent posts of accounts that have auto-replies */
export async function pollComments() {
  const accs = await sql<TikTokAccountRow[]>`
    SELECT a.* FROM tiktok_accounts a
    WHERE a.status = 'active' AND a.automation_enabled
      AND EXISTS (SELECT 1 FROM tiktok_automations t WHERE t.active AND t.workspace_id = a.workspace_id AND (t.account_id IS NULL OR t.account_id = a.id))`;
  let seen = 0;
  for (const a of accs) {
    try {
      const vids = await sql<{ item_id: string }[]>`
        SELECT item_id FROM tiktok_videos WHERE account_id = ${a.id} AND (create_time IS NULL OR create_time > now() - interval '30 days')
        ORDER BY create_time DESC NULLS LAST LIMIT 10`;
      const extra = await sql<{ video_id: string }[]>`
        SELECT DISTINCT unnest(video_ids) AS video_id FROM tiktok_automations WHERE active AND (account_id = ${a.id} OR account_id IS NULL) AND workspace_id = ${a.workspace_id}`;
      const ids = [...new Set([...vids.map((v) => v.item_id), ...extra.map((e) => e.video_id)])].slice(0, 20);
      for (const vid of ids) {
        const d: any = await withTikTok(a, (c) => c.listComments(vid, { max_count: 30 }));
        for (const raw of d.comments ?? []) {
          if (await ingestComment(a, fromApi(raw, vid))) seen++;
        }
      }
      await sql`UPDATE tiktok_accounts SET comments_checked_at = now() WHERE id = ${a.id}`;
    } catch (err: any) {
      logger.warn({ tiktokAccountId: a.id, err: err.message }, 'tiktok comment poll failed');
    }
  }
  return seen;
}

registerJob('tiktok.comments.poll', async () => {
  try {
    await pollComments();
  } finally {
    await enqueue('tiktok.comments.poll', {}, { delayMs: 10 * 60_000, dedupeKey: 'tiktok.comments.poll' });
  }
});
