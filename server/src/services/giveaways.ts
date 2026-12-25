import crypto from 'node:crypto';
import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { inWs, requireWs } from '../context.js';
import { GraphError } from '../graph.js';
import { IgAccountRow, clientFor, getAccount, handleGraphError } from './accounts.js';
import { upsertContact, getContact } from './contacts.js';
import { sendMessageData } from './messaging.js';
import { emit } from './events.js';

/**
 * Giveaway picker: reads every comment of a post through the official API, applies the rules,
 * and picks winners with a cryptographically secure random draw. The eligible list is saved and hashed as proof.
 * "Must follow" can only be checked for people who have messaged the account (Instagram's rule for the profile API),
 * so the user chooses what happens to people whose follow status can't be seen.
 */

export const rulesSchema = z.object({
  winners: z.number().int().min(1).max(50).default(1),
  backups: z.number().int().min(0).max(20).default(2),
  keyword: z.string().trim().max(100).optional().default(''),
  min_mentions: z.number().int().min(0).max(10).default(0),
  one_entry_per_person: z.boolean().default(true),
  include_replies: z.boolean().default(false),
  exclude_own_account: z.boolean().default(true),
  exclude_usernames: z.array(z.string().trim().max(60)).max(200).default([]),
  ends_at: z.string().datetime({ offset: true }).nullable().optional(),
  must_follow: z.boolean().default(false),
  unknown_follow: z.enum(['exclude', 'include']).default('exclude'),
});
export type Rules = z.infer<typeof rulesSchema>;

const createInput = z.object({
  account_id: z.string().uuid(),
  media_id: z.string().trim().min(1).max(64),
  title: z.string().trim().max(120).optional(),
  rules: rulesSchema.default({} as any),
});

export async function listGiveaways() {
  return sql`
    SELECT g.id, g.title, g.account_id, a.username AS account_username, g.media_id, g.media_permalink, g.status, g.comments_read,
      g.entrants_count, g.eligible_count, g.winners, g.drawn_at, g.created_at, g.message
    FROM giveaways g JOIN ig_accounts a ON a.id = g.account_id
    WHERE ${inWs('g.workspace_id')} ORDER BY g.created_at DESC LIMIT 200`;
}

export async function getGiveaway(id: string) {
  const [g] = await sql`
    SELECT g.*, a.username AS account_username FROM giveaways g JOIN ig_accounts a ON a.id = g.account_id
    WHERE g.id = ${id} AND ${inWs('g.workspace_id')}`;
  if (!g) throw new HttpError(404, 'Giveaway not found');
  return g;
}

export async function createGiveaway(raw: unknown) {
  const i = createInput.parse(raw);
  const account = await getAccount(i.account_id);
  let media: any;
  try {
    media = await clientFor(account).getMedia(i.media_id);
  } catch (err) {
    await handleGraphError(account, err);
    if (err instanceof GraphError) throw new HttpError(400, `Instagram could not find that post for @${account.username}: ${err.message}`);
    throw err;
  }
  const title = i.title || `Giveaway on ${String(media?.caption ?? 'post').slice(0, 40)}`;
  const [g] = await sql`
    INSERT INTO giveaways (workspace_id, account_id, title, media_id, media_permalink, media_caption, rules)
    VALUES (${requireWs()}, ${account.id}, ${title}, ${i.media_id}, ${media?.permalink ?? null}, ${String(media?.caption ?? '').slice(0, 2200)}, ${sql.json(i.rules as any)})
    RETURNING id`;
  return getGiveaway(g!.id);
}

export async function updateGiveaway(id: string, raw: unknown) {
  const g = await getGiveaway(id);
  if (g.status === 'drawing') throw new HttpError(409, 'The draw is running');
  const i = z.object({ title: z.string().trim().min(1).max(120).optional(), rules: rulesSchema.optional() }).parse(raw);
  await sql`UPDATE giveaways SET title = ${i.title ?? g.title}, rules = ${sql.json((i.rules ?? g.rules) as any)}, updated_at = now() WHERE id = ${id}`;
  return getGiveaway(id);
}

export async function deleteGiveaway(id: string) {
  await getGiveaway(id);
  await sql`DELETE FROM giveaways WHERE id = ${id}`;
  return { ok: true };
}

export async function requestDraw(id: string) {
  const g = await getGiveaway(id);
  if (g.status === 'drawing') return g;
  await sql`UPDATE giveaways SET status = 'drawing', message = NULL, updated_at = now() WHERE id = ${id}`;
  await enqueue('giveaway.draw', { giveawayId: id }, { maxAttempts: 1, dedupeKey: `giveaway.draw:${id}` });
  return getGiveaway(id);
}

export function countMentions(text: string) {
  return (text.match(/(^|[^\w.])@[A-Za-z0-9._]{1,30}/g) ?? []).length;
}

export interface Entry {
  comment_id: string;
  user_id: string | null;
  username: string | null;
  text: string;
  commented_at: string | null;
  eligible: boolean;
  reason: string | null;
}

/** Apply the rules to the comments (in time order). Follow checks happen later, only for drawn people. */
export function applyRules(comments: { id: string; text?: string; timestamp?: string; username?: string; from?: { id?: string; username?: string } }[], rules: Rules, ownUsername: string): Entry[] {
  const seen = new Set<string>();
  const excluded = new Set(rules.exclude_usernames.map((u) => u.replace(/^@/, '').toLowerCase()).filter(Boolean));
  const kw = rules.keyword?.trim().toLowerCase() ?? '';
  const ends = rules.ends_at ? new Date(rules.ends_at).getTime() : null;
  const sorted = [...comments].sort((a, b) => String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')));
  return sorted.map((c) => {
    const username = (c.username ?? c.from?.username ?? '').toLowerCase() || null;
    const userId = c.from?.id ? String(c.from.id) : null;
    const text = String(c.text ?? '');
    const who = userId ?? username ?? c.id;
    let reason: string | null = null;
    if (rules.exclude_own_account && username && username === ownUsername.toLowerCase()) reason = 'your own account';
    else if (username && excluded.has(username)) reason = 'excluded by name';
    else if (ends && c.timestamp && new Date(c.timestamp).getTime() > ends) reason = 'commented after the end time';
    else if (kw && !text.toLowerCase().includes(kw)) reason = `no "${rules.keyword}" in the comment`;
    else if (rules.min_mentions > 0 && countMentions(text) < rules.min_mentions) reason = `tagged fewer than ${rules.min_mentions} friend(s)`;
    else if (rules.one_entry_per_person && seen.has(who)) reason = 'already entered';
    if (!reason) seen.add(who);
    return { comment_id: String(c.id), user_id: userId, username, text: text.slice(0, 1000), commented_at: c.timestamp ?? null, eligible: !reason, reason };
  });
}

/** Fisher-Yates with crypto.randomInt */
export function secureShuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

async function readAllComments(account: IgAccountRow, mediaId: string, includeReplies: boolean) {
  const client = clientFor(account);
  const out: any[] = [];
  let after: string | undefined;
  for (let page = 0; page < 400; page++) {
    const r: any = await client.listComments(mediaId, 50, after);
    for (const c of r?.data ?? []) {
      out.push(c);
      if (includeReplies) for (const rep of c?.replies?.data ?? []) out.push(rep);
    }
    after = r?.paging?.cursors?.after;
    if (!r?.paging?.next || !after) break;
  }
  return out;
}

/** true / false, or null when Instagram does not tell (the person never messaged the account). */
async function followsAccount(account: IgAccountRow, userId: string | null): Promise<boolean | null> {
  if (!userId) return null;
  const [known] = await sql<{ is_follower: boolean | null; profile_fetched_at: Date | null }[]>`
    SELECT is_follower, profile_fetched_at FROM contacts WHERE account_id = ${account.id} AND igsid = ${userId}`;
  try {
    const p: any = await clientFor(account).userProfile(userId);
    if (typeof p?.is_user_follow_business === 'boolean') return p.is_user_follow_business;
  } catch (err) {
    if (err instanceof GraphError && err.isAuthError) throw err;
  }
  return typeof known?.is_follower === 'boolean' ? known.is_follower : null;
}

export async function runDraw(id: string) {
  const [g] = await sql`SELECT * FROM giveaways WHERE id = ${id}`;
  if (!g) return;
  const account = await getAccount(g.account_id);
  const rules = rulesSchema.parse(g.rules ?? {});
  try {
    const comments = await readAllComments(account, g.media_id, rules.include_replies);
    const entries = applyRules(comments, rules, account.username);
    const eligible = entries.filter((e) => e.eligible);
    const proof = crypto.createHash('sha256').update(eligible.map((e) => `${e.comment_id}:${e.username ?? ''}`).sort().join('\n')).digest('hex');
    const order = secureShuffle(eligible);
    const need = rules.winners + rules.backups;
    const picked: (Entry & { follows: boolean | null })[] = [];
    let checks = 0;
    for (const e of order) {
      if (picked.length >= need) break;
      let follows: boolean | null = null;
      if (rules.must_follow) {
        if (checks >= 400) break;
        checks++;
        follows = await followsAccount(account, e.user_id);
        if (follows === false) {
          e.eligible = false;
          e.reason = 'does not follow the account';
          continue;
        }
        if (follows === null && rules.unknown_follow === 'exclude') {
          e.eligible = false;
          e.reason = 'follow status unknown (never messaged the account)';
          continue;
        }
      }
      picked.push({ ...e, follows });
    }
    const winners = picked.slice(0, rules.winners);
    const backups = picked.slice(rules.winners);
    await sql.begin(async (tx) => {
      await tx`DELETE FROM giveaway_entries WHERE giveaway_id = ${id}`;
      for (let k = 0; k < entries.length; k += 500) {
        const chunk = entries.slice(k, k + 500).map((e) => ({
          giveaway_id: id, comment_id: e.comment_id, user_id: e.user_id, username: e.username, text: e.text,
          commented_at: e.commented_at ? new Date(e.commented_at) : null, eligible: e.eligible, reason: e.reason,
        }));
        if (chunk.length) await tx`INSERT INTO giveaway_entries ${tx(chunk)} ON CONFLICT DO NOTHING`;
      }
      const shortfall = winners.length < rules.winners ? `Only ${winners.length} of ${rules.winners} winners could be picked.` : null;
      await tx`
        UPDATE giveaways SET status = 'drawn', comments_read = ${comments.length}, entrants_count = ${new Set(entries.map((e) => e.user_id ?? e.username ?? e.comment_id)).size},
          eligible_count = ${eligible.length}, winners = ${sql.json(winners as any)}, backups = ${sql.json(backups as any)},
          entrants_hash = ${proof}, drawn_at = now(), message = ${shortfall}, updated_at = now()
        WHERE id = ${id}`;
    });
    await emit({ type: 'giveaway.drawn', accountId: account.id, data: { giveaway_id: id, winners: winners.map((w) => w.username) } });
  } catch (err: any) {
    await handleGraphError(account, err);
    logger.warn({ err: err.message, giveaway: id }, 'giveaway draw failed');
    await sql`UPDATE giveaways SET status = 'failed', message = ${String(err?.message ?? err).slice(0, 500)}, updated_at = now() WHERE id = ${id}`;
  }
}

registerJob('giveaway.draw', async ({ giveawayId }) => {
  await runDraw(giveawayId);
});

export async function listEntries(id: string, opts: { eligible?: boolean; limit?: number; offset?: number } = {}) {
  await getGiveaway(id);
  return sql`
    SELECT comment_id, user_id, username, text, commented_at, eligible, reason FROM giveaway_entries
    WHERE giveaway_id = ${id} AND (${opts.eligible ?? null}::boolean IS NULL OR eligible = ${opts.eligible ?? null}::boolean)
    ORDER BY commented_at NULLS LAST LIMIT ${Math.min(Math.max(opts.limit ?? 200, 1), 5000)} OFFSET ${Math.max(opts.offset ?? 0, 0)}`;
}

export async function entriesCsv(id: string) {
  const rows = await listEntries(id, { limit: 5000 });
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return ['comment_id,username,commented_at,eligible,reason,text', ...rows.map((r: any) => [r.comment_id, r.username, r.commented_at?.toISOString?.() ?? '', r.eligible, r.reason ?? '', r.text].map(esc).join(','))].join('\n');
}

/** Message the winners: a public reply under their comment and/or one private DM (Instagram allows one per comment, within 7 days). */
export async function notifyWinners(id: string, raw: unknown) {
  const g = await getGiveaway(id);
  if (g.status !== 'drawn') throw new HttpError(409, 'Draw the winners first');
  const i = z.object({ message: z.string().trim().min(1).max(900), public_reply: z.boolean().default(false), private_reply: z.boolean().default(true) }).parse(raw);
  if (!i.public_reply && !i.private_reply) throw new HttpError(400, 'Choose a public reply, a DM, or both');
  const account = await getAccount(g.account_id);
  const results: { username: string | null; public_reply?: string; dm?: string }[] = [];
  const winners: any[] = g.winners ?? [];
  for (const w of winners) {
    const text = i.message.replace(/\{\{\s*username\s*\}\}/g, w.username ? '@' + w.username : '');
    const r: { username: string | null; public_reply?: string; dm?: string } = { username: w.username };
    if (i.public_reply) {
      try {
        await clientFor(account).replyToComment(w.comment_id, text);
        r.public_reply = 'sent';
      } catch (err: any) {
        await handleGraphError(account, err);
        r.public_reply = `failed: ${err.message}`;
      }
    }
    if (i.private_reply) {
      if (!w.user_id) r.dm = 'failed: no Instagram id for this person';
      else if (w.commented_at && Date.now() - new Date(w.commented_at).getTime() > 7 * 86400_000) r.dm = 'not sent: the comment is older than 7 days (Instagram limit)';
      else {
        try {
          const { contact } = await upsertContact(account.id, w.user_id, { username: w.username, source: 'comment' });
          await sendMessageData(account, await getContact(contact.id), { text }, { source: 'giveaway', commentId: w.comment_id });
          r.dm = 'sent';
        } catch (err: any) {
          r.dm = `failed: ${err.message}`;
        }
      }
    }
    w.notified = { ...r, at: new Date().toISOString() };
    results.push(r);
  }
  await sql`UPDATE giveaways SET winners = ${sql.json(winners)}, updated_at = now() WHERE id = ${id}`;
  return { results };
}
