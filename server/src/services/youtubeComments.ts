import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { onlyGiven } from '../util/patch.js';
import { inWs, requireWs } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import { YouTubeError, explainYouTubeError } from '../youtubeApi.js';
import { matches } from './tiktokComments.js';
import { YouTubeChannelRow, callYouTube, getChannel, withYouTube, withinBudget } from './youtube.js';

/**
 * Comments on the connected channels' own videos: an inbox (incl. comments YouTube held for review), replies, moderation
 * (approve, hold, hide, hide + ban the author) and comment auto-replies / auto-moderation by keyword.
 * YouTube has no DMs and no comment webhooks, so igauto reads the channel's newest comments every 10 minutes.
 * Each reply or moderation costs 50 of the project's 10,000 daily quota units, so auto-replies stop at the daily budget.
 */

export const YT_REPLY_MAX = 10_000;

export interface YouTubeCommentInput {
  comment_id: string;
  video_id: string | null;
  parent_id?: string | null;
  author_channel_id?: string | null;
  author_name?: string | null;
  author_image?: string | null;
  text?: string | null;
  likes?: number | null;
  reply_count?: number | null;
  moderation?: string | null;
  created_at?: Date | null;
}

function fromComment(c: any, extra: { video_id?: string | null; parent_id?: string | null; reply_count?: number | null; moderation?: string | null } = {}): YouTubeCommentInput {
  const s = c?.snippet ?? {};
  return {
    comment_id: String(c.id),
    video_id: extra.video_id ?? s.videoId ?? null,
    parent_id: extra.parent_id ?? s.parentId ?? null,
    author_channel_id: s.authorChannelId?.value ?? null,
    author_name: s.authorDisplayName ?? null,
    author_image: s.authorProfileImageUrl ?? null,
    text: s.textOriginal ?? s.textDisplay ?? null,
    likes: s.likeCount ?? null,
    reply_count: extra.reply_count ?? null,
    moderation: extra.moderation ?? s.moderationStatus ?? 'published',
    created_at: s.publishedAt ? new Date(s.publishedAt) : null,
  };
}

/** Comments of a comment thread (the top-level comment and the replies YouTube included) */
function fromThread(t: any, moderation?: string): YouTubeCommentInput[] {
  const top = t.snippet?.topLevelComment;
  if (!top) return [];
  const videoId = t.snippet?.videoId ?? top.snippet?.videoId ?? null;
  const out = [fromComment(top, { video_id: videoId, reply_count: t.snippet?.totalReplyCount ?? null, moderation: moderation ?? top.snippet?.moderationStatus })];
  for (const r of t.replies?.comments ?? []) out.push(fromComment(r, { video_id: videoId, parent_id: top.id }));
  return out;
}

export async function saveComment(ch: YouTubeChannelRow, c: YouTubeCommentInput): Promise<boolean> {
  const owner = !!c.author_channel_id && c.author_channel_id === ch.channel_id;
  const rows = await sql<{ inserted: boolean }[]>`
    INSERT INTO youtube_comments (channel_id, comment_id, video_id, parent_id, author_channel_id, author_name, author_image, text, likes, reply_count, moderation, owner, created_at)
    VALUES (${ch.id}, ${c.comment_id}, ${c.video_id}, ${c.parent_id ?? null}, ${c.author_channel_id ?? null}, ${c.author_name ?? null}, ${c.author_image ?? null},
      ${c.text ?? null}, ${c.likes ?? null}, ${c.reply_count ?? null}, ${c.moderation ?? 'published'}, ${owner}, ${c.created_at ?? new Date()})
    ON CONFLICT (channel_id, comment_id) DO UPDATE SET
      text = COALESCE(EXCLUDED.text, youtube_comments.text), likes = COALESCE(EXCLUDED.likes, youtube_comments.likes),
      reply_count = COALESCE(EXCLUDED.reply_count, youtube_comments.reply_count), author_name = COALESCE(EXCLUDED.author_name, youtube_comments.author_name),
      moderation = EXCLUDED.moderation
    RETURNING (xmax = 0) AS inserted`;
  return !!rows[0]?.inserted;
}

// ---------------------------------------------------------------- inbox and moderation

export async function listRecentComments(opts: { channelId?: string; videoId?: string; limit?: number; unanswered?: boolean; moderation?: string } = {}) {
  return sql`
    SELECT c.*, ch.title AS channel_title, v.title AS video_title, v.thumbnail_url AS video_thumbnail
    FROM youtube_comments c JOIN youtube_channels ch ON ch.id = c.channel_id
    LEFT JOIN youtube_videos v ON v.channel_id = c.channel_id AND v.video_id = c.video_id
    WHERE ${inWs('ch.workspace_id')}
      AND (${opts.channelId ?? null}::uuid IS NULL OR c.channel_id = ${opts.channelId ?? null}::uuid)
      AND (${opts.videoId ?? null}::text IS NULL OR c.video_id = ${opts.videoId ?? null})
      AND (${opts.moderation ?? null}::text IS NULL OR c.moderation = ${opts.moderation ?? null})
      AND (${!!opts.unanswered} = false OR (c.replied_at IS NULL AND NOT c.owner AND c.parent_id IS NULL))
    ORDER BY c.created_at DESC NULLS LAST LIMIT ${Math.min(Math.max(opts.limit ?? 100, 1), 500)}`;
}

/** Read the comments of one video from YouTube now (and save them) */
export async function fetchVideoComments(channelId: string, videoId: string, opts: { limit?: number; held?: boolean } = {}) {
  const ch = await getChannel(channelId);
  const out: YouTubeCommentInput[] = [];
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  let token: string | undefined;
  while (out.length < limit) {
    const r: any = await callYouTube(ch, (c) => c.commentThreads({ videoId, order: 'time', pageToken: token, moderationStatus: opts.held ? 'heldForReview' : undefined }));
    for (const t of r.items ?? []) {
      for (const c of fromThread(t, opts.held ? 'heldForReview' : undefined)) {
        out.push(c);
        await ingestComment(ch, c);
      }
    }
    token = r.nextPageToken;
    if (!token || !(r.items ?? []).length) break;
  }
  return out.slice(0, limit);
}

export async function replyToComment(channelId: string, commentId: string, text: string) {
  const ch = await getChannel(channelId);
  const t = String(text ?? '').trim();
  if (!t) throw new HttpError(400, 'Write the reply');
  if (t.length > YT_REPLY_MAX) throw new HttpError(400, `YouTube replies can be up to ${YT_REPLY_MAX} characters`);
  // replies always go under the top-level comment
  const [row] = await sql<{ parent_id: string | null; video_id: string | null; moderation: string }[]>`SELECT parent_id, video_id, moderation FROM youtube_comments WHERE channel_id = ${ch.id} AND comment_id = ${commentId}`;
  const parent = row?.parent_id ?? (commentId.includes('.') ? commentId.split('.')[0]! : commentId);
  if (row && row.moderation !== 'published') throw new HttpError(409, 'This comment is not public (held for review or hidden). Approve it first, then reply.');
  const d: any = await callYouTube(ch, (c) => c.reply(parent, t));
  await sql`UPDATE youtube_comments SET replied_at = now(), reply_text = ${t} WHERE channel_id = ${ch.id} AND comment_id = ${commentId}`;
  if (d?.id) await saveComment(ch, { comment_id: String(d.id), video_id: row?.video_id ?? null, parent_id: parent, text: t, author_channel_id: ch.channel_id, author_name: ch.title, created_at: new Date() });
  return { ok: true, comment_id: d?.id ? String(d.id) : null };
}

export async function commentOnVideo(channelId: string, videoId: string, text: string) {
  const ch = await getChannel(channelId);
  const t = String(text ?? '').trim();
  if (!t || t.length > YT_REPLY_MAX) throw new HttpError(400, `A YouTube comment needs 1 to ${YT_REPLY_MAX} characters`);
  const d: any = await callYouTube(ch, (c) => c.topLevelComment(videoId, t));
  return { ok: true, comment_id: d?.id ? String(d.id) : null, note: "YouTube's API can not pin comments: pin it in YouTube Studio." };
}

export const MODERATION_ACTIONS = ['approve', 'hold', 'hide', 'hide_and_ban', 'delete'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export async function moderateComment(channelId: string, commentId: string, action: ModerationAction) {
  const ch = await getChannel(channelId);
  const [row] = await sql<{ owner: boolean }[]>`SELECT owner FROM youtube_comments WHERE channel_id = ${ch.id} AND comment_id = ${commentId}`;
  if (action === 'delete') {
    if (row && !row.owner) throw new HttpError(400, "YouTube's API deletes only the channel's own comments. Hide other people's comments instead (hidden comments are removed from the video).");
    await callYouTube(ch, (c) => c.deleteComment(commentId));
    await sql`DELETE FROM youtube_comments WHERE channel_id = ${ch.id} AND comment_id = ${commentId}`;
    return { ok: true };
  }
  const status = action === 'approve' ? 'published' : action === 'hold' ? 'heldForReview' : 'rejected';
  await callYouTube(ch, (c) => c.setModeration([commentId], status, action === 'hide_and_ban'));
  await sql`UPDATE youtube_comments SET moderation = ${status} WHERE channel_id = ${ch.id} AND comment_id = ${commentId}`;
  return { ok: true, note: action === 'hide_and_ban' ? 'The comment was hidden and the author is hidden on your channel from now on.' : undefined };
}

// ---------------------------------------------------------------- auto-replies and auto-moderation

export const automationInput = z.object({
  name: z.string().trim().min(1).max(80),
  channel_id: z.string().uuid().nullable().optional(),
  match_type: z.enum(['contains', 'exact', 'any']).default('contains'),
  keywords: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  video_ids: z.array(z.string().trim().regex(/^[A-Za-z0-9_-]{11}$/, 'YouTube video ids have 11 characters')).max(50).default([]),
  replies: z.array(z.string().trim().min(1).max(YT_REPLY_MAX)).max(10).default([]),
  moderation: z.enum(['none', 'hold', 'hide', 'hide_and_ban']).default('none'),
  once_per_user: z.boolean().default(true),
  active: z.boolean().default(true),
});

export async function listAutomations(channelId?: string) {
  return sql`
    SELECT t.*, c.title AS channel_title FROM youtube_automations t LEFT JOIN youtube_channels c ON c.id = t.channel_id
    WHERE ${inWs('t.workspace_id')} AND (${channelId ?? null}::uuid IS NULL OR t.channel_id IS NULL OR t.channel_id = ${channelId ?? null}::uuid)
    ORDER BY t.created_at DESC`;
}

export async function getAutomation(id: string) {
  const [r] = await sql`SELECT * FROM youtube_automations WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'YouTube auto-reply not found');
  const runs = await sql`SELECT * FROM youtube_automation_runs WHERE automation_id = ${id} ORDER BY created_at DESC LIMIT 50`;
  return { ...r, recent_runs: runs };
}

function validate(i: z.infer<typeof automationInput>) {
  if (i.match_type !== 'any' && !i.keywords.length) throw new HttpError(400, 'Add at least one keyword, or choose "any comment"');
  if (!i.replies.length && i.moderation === 'none') throw new HttpError(400, 'Give at least one reply, or choose what to do with matching comments (hold, hide, hide and ban)');
  if (i.replies.length && (i.moderation === 'hide' || i.moderation === 'hide_and_ban')) throw new HttpError(400, 'A hidden comment can not get a reply. Choose replies or hiding, not both.');
  const notes: string[] = [];
  if (i.replies.length === 1) notes.push('Add a few different replies: YouTube may hold repeated identical replies as spam.');
  if (i.replies.some((r) => /https?:\/\//i.test(r))) notes.push('YouTube often holds replies with links for review or as spam. Test it, or point people to the link in your description.');
  return notes.join(' ');
}

export async function createAutomation(raw: unknown) {
  const p = automationInput.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid auto-reply', p.error.issues.slice(0, 10));
  const i = p.data;
  const note = validate(i);
  if (i.channel_id) await getChannel(i.channel_id);
  const [row] = await sql`
    INSERT INTO youtube_automations (workspace_id, channel_id, name, match_type, keywords, video_ids, replies, moderation, once_per_user, active)
    VALUES (${requireWs()}, ${i.channel_id ?? null}, ${i.name}, ${i.match_type}, ${i.keywords.map((k) => k.toLowerCase())}, ${i.video_ids}, ${i.replies},
      ${i.moderation}, ${i.once_per_user}, ${i.active})
    RETURNING *`;
  return { ...row, note: note || undefined };
}

export async function updateAutomation(id: string, raw: unknown) {
  const cur: any = await getAutomation(id);
  const p = automationInput.partial().safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid auto-reply', p.error.issues.slice(0, 10));
  const merged = { ...cur, ...onlyGiven(p.data, raw) } as any;
  const note = validate(merged);
  if (merged.channel_id) await getChannel(merged.channel_id);
  const [row] = await sql`
    UPDATE youtube_automations SET name = ${merged.name}, channel_id = ${merged.channel_id ?? null}, match_type = ${merged.match_type},
      keywords = ${merged.keywords.map((k: string) => k.toLowerCase())}, video_ids = ${merged.video_ids}, replies = ${merged.replies},
      moderation = ${merged.moderation}, once_per_user = ${merged.once_per_user}, active = ${merged.active}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  return { ...row, note: note || undefined };
}

export async function deleteAutomation(id: string) {
  await getAutomation(id);
  await sql`DELETE FROM youtube_automations WHERE id = ${id}`;
  return { ok: true };
}

function fill(template: string, c: { author_name?: string | null }) {
  const name = (c.author_name ?? '').replace(/^@/, '') || 'there';
  return template.replace(/\{\{\s*name\s*\}\}|\{name\}/g, name).replace(/\{\{\s*username\s*\}\}|\{username\}/g, c.author_name?.startsWith('@') ? c.author_name : name).trim();
}

/** Run auto-replies for a newly seen top-level comment */
export async function runAutomations(ch: YouTubeChannelRow, c: YouTubeCommentInput) {
  if (!ch.automation_enabled || ch.status !== 'active') return 0;
  if (c.author_channel_id === ch.channel_id || c.parent_id || !c.text) return 0;
  const autos = await sql<any[]>`
    SELECT * FROM youtube_automations WHERE workspace_id = ${ch.workspace_id} AND active AND (channel_id IS NULL OR channel_id = ${ch.id}) ORDER BY created_at`;
  let fired = 0;
  for (const auto of autos) {
    if (c.created_at && new Date(c.created_at).getTime() < new Date(auto.created_at).getTime() - 60_000) continue; // only comments made after it was set up
    if (auto.video_ids.length && (!c.video_id || !auto.video_ids.includes(c.video_id))) continue;
    if (!matches(auto, c.text)) continue;
    const wantsReply = auto.replies.length > 0 && auto.moderation !== 'hide' && auto.moderation !== 'hide_and_ban';
    if (wantsReply && c.moderation && c.moderation !== 'published') continue; // held comments are not public: no reply
    if (auto.once_per_user && c.author_channel_id && wantsReply) {
      const [seen] = await sql`SELECT 1 FROM youtube_automation_runs WHERE automation_id = ${auto.id} AND author_channel_id = ${c.author_channel_id} AND status = 'replied' LIMIT 1`;
      if (seen) continue;
    }
    const cost = (wantsReply ? 50 : 0) + (auto.moderation !== 'none' ? 50 : 0);
    const claimed = await sql`
      INSERT INTO youtube_automation_runs (automation_id, channel_id, comment_id, video_id, author_channel_id, author_name, status)
      VALUES (${auto.id}, ${ch.id}, ${c.comment_id}, ${c.video_id}, ${c.author_channel_id ?? null}, ${c.author_name ?? null}, 'pending')
      ON CONFLICT (automation_id, comment_id) DO NOTHING RETURNING id`;
    if (!claimed.length) continue;
    if (!(await withinBudget(cost))) {
      await sql`UPDATE youtube_automation_runs SET status = 'skipped', error = 'Daily YouTube quota budget reached (Settings > YouTube app)' WHERE id = ${claimed[0]!.id}`;
      break;
    }
    try {
      let reply: string | null = null;
      let replyId: string | null = null;
      if (wantsReply) {
        reply = fill(auto.replies[Math.floor(Math.random() * auto.replies.length)], c);
        const d: any = await withYouTube(ch, (cl) => cl.reply(c.comment_id, reply!));
        replyId = d?.id ? String(d.id) : null;
        await sql`UPDATE youtube_comments SET replied_at = now(), reply_text = ${reply} WHERE channel_id = ${ch.id} AND comment_id = ${c.comment_id}`;
      }
      if (auto.moderation !== 'none') {
        const status = auto.moderation === 'hold' ? 'heldForReview' : 'rejected';
        await withYouTube(ch, (cl) => cl.setModeration([c.comment_id], status, auto.moderation === 'hide_and_ban'));
        await sql`UPDATE youtube_comments SET moderation = ${status} WHERE channel_id = ${ch.id} AND comment_id = ${c.comment_id}`;
      }
      await sql`UPDATE youtube_automation_runs SET status = ${wantsReply ? 'replied' : 'moderated'}, reply_text = ${reply}, reply_comment_id = ${replyId} WHERE id = ${claimed[0]!.id}`;
      await sql`UPDATE youtube_automations SET fired_count = fired_count + 1, last_fired_at = now() WHERE id = ${auto.id}`;
      await emit({ type: 'youtube.comment_replied', workspaceId: ch.workspace_id, data: { automation_id: auto.id, channel: ch.title, comment_id: c.comment_id, video_id: c.video_id, author: c.author_name, reply, moderation: auto.moderation } });
      fired++;
      break; // one automation per comment
    } catch (err) {
      const msg = explainYouTubeError(err);
      await sql`UPDATE youtube_automation_runs SET status = 'failed', error = ${msg.slice(0, 500)} WHERE id = ${claimed[0]!.id}`;
      logger.warn({ automationId: auto.id, err: msg }, 'youtube auto-reply failed');
      if (err instanceof YouTubeError && (err.isAuthError || err.isQuota)) break;
    }
  }
  await sql`UPDATE youtube_comments SET handled = true WHERE channel_id = ${ch.id} AND comment_id = ${c.comment_id}`;
  return fired;
}

export async function ingestComment(ch: YouTubeChannelRow, c: YouTubeCommentInput) {
  const isNew = await saveComment(ch, c);
  if (isNew) {
    await emit({ type: 'youtube.comment', workspaceId: ch.workspace_id, data: { channel: ch.title, comment_id: c.comment_id, video_id: c.video_id, author: c.author_name, text: c.text, moderation: c.moderation } });
    if (!c.parent_id) await runAutomations(ch, c);
  }
  return isNew;
}

/** Newest comments across the channel (1 quota unit per 100 comment threads), and the ones held for review hourly */
export async function pollChannel(ch: YouTubeChannelRow) {
  let seen = 0;
  const since = ch.comments_checked_at ? new Date(ch.comments_checked_at).getTime() - 30 * 60_000 : 0;
  let token: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r: any = await withYouTube(ch, (c) => c.commentThreads({ allThreadsRelatedToChannelId: ch.channel_id, order: 'time', pageToken: token }));
    let old = false;
    for (const t of r.items ?? []) {
      const updated = new Date(t.snippet?.topLevelComment?.snippet?.updatedAt ?? t.snippet?.topLevelComment?.snippet?.publishedAt ?? 0).getTime();
      for (const c of fromThread(t)) if (await ingestComment(ch, c)) seen++;
      if (since && updated < since) old = true;
    }
    token = r.nextPageToken;
    if (!token || old || !since) break;
  }
  await sql`UPDATE youtube_channels SET comments_checked_at = now() WHERE id = ${ch.id}`;
  if (!ch.held_checked_at || Date.now() - new Date(ch.held_checked_at).getTime() > 55 * 60_000) {
    try {
      const r: any = await withYouTube(ch, (c) => c.commentThreads({ allThreadsRelatedToChannelId: ch.channel_id, order: 'time', moderationStatus: 'heldForReview' }));
      for (const t of r.items ?? []) for (const c of fromThread(t, 'heldForReview')) if (await ingestComment(ch, c)) seen++;
    } catch (err) {
      logger.info({ err: explainYouTubeError(err) }, 'youtube held comments not readable');
    }
    await sql`UPDATE youtube_channels SET held_checked_at = now() WHERE id = ${ch.id}`;
  }
  return seen;
}

export async function pollComments() {
  const chans = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE status = 'active'`;
  let seen = 0;
  for (const ch of chans) {
    try {
      seen += await pollChannel(ch);
    } catch (err: any) {
      logger.warn({ youtubeChannelId: ch.id, err: explainYouTubeError(err) }, 'youtube comment poll failed');
    }
  }
  return seen;
}

registerJob('youtube.comments.poll', async () => {
  try {
    await pollComments();
  } finally {
    await enqueue('youtube.comments.poll', {}, { delayMs: 10 * 60_000, dedupeKey: 'youtube.comments.poll' });
  }
});

export async function checkCommentsNow(channelId: string) {
  const ch = await getChannel(channelId);
  try {
    const n = await pollChannel({ ...ch, held_checked_at: null });
    return { new_comments: n };
  } catch (err) {
    if (err instanceof YouTubeError) throw new HttpError(err.isQuota ? 429 : 400, explainYouTubeError(err));
    throw err;
  }
}
