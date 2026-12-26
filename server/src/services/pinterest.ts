import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sql } from '../db.js';
import { config } from '../config.js';
import { decrypt, encrypt } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { assertPublicUrl } from '../util/net.js';
import { inWs, requireWs } from '../context.js';
import { RetryLater, enqueue, registerJob } from '../jobs.js';
import { getPinterestApp, urls } from '../settings.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import {
  PinterestClient,
  PinterestEnv,
  PinterestError,
  exchangePinterestCode,
  explainPinterestError,
  refreshPinterestToken,
  revokePinterestToken,
  uploadVideoFile,
} from '../pinterestApi.js';

/**
 * Pinterest accounts, boards and the Pin scheduler.
 * Each connected account belongs to one workspace and to one environment: "production" (api.pinterest.com) or
 * "sandbox" (api-sandbox.pinterest.com, for apps on Trial access: Pins there are visible only to the account owner).
 */

export interface PinterestAccountRow {
  id: string;
  workspace_id: string;
  env: PinterestEnv;
  pinterest_user_id: string;
  username: string;
  business_name: string | null;
  profile_image: string | null;
  account_type: string | null;
  website_url: string | null;
  brand_notes: string;
  follower_count: number | null;
  following_count: number | null;
  monthly_views: string | null;
  board_count: number | null;
  pin_count: number | null;
  access_token_enc: string;
  refresh_token_enc: string | null;
  token_expires_at: Date | null;
  refresh_expires_at: Date | null;
  scopes: string[];
  status: string;
  status_message: string | null;
  last_synced_at: Date | null;
  created_at: Date;
}

export function publicPinterestAccount(a: PinterestAccountRow) {
  const { access_token_enc: _a, refresh_token_enc: _r, ...rest } = a;
  return { ...rest, can_refresh: !!a.refresh_token_enc };
}

export function pinterestClient(a: PinterestAccountRow) {
  return new PinterestClient(decrypt(a.access_token_enc), a.env);
}

export async function listPinterestAccounts() {
  const rows = await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE ${inWs('workspace_id')} ORDER BY created_at`;
  return rows.map(publicPinterestAccount);
}

export async function getPinterestAccount(id: string): Promise<PinterestAccountRow> {
  const [r] = await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'Pinterest account not found');
  return r;
}

/** By uuid, Pinterest user id or username (with or without @). With no ref: the workspace's only/first active account. */
export async function resolvePinterestAccount(ref?: string | null): Promise<PinterestAccountRow> {
  if (!ref) {
    const [r] = await sql<PinterestAccountRow[]>`
      SELECT * FROM pinterest_accounts WHERE ${inWs('workspace_id')} ORDER BY (status = 'active') DESC, (env = 'production') DESC, created_at LIMIT 1`;
    if (!r) throw new HttpError(400, 'Connect a Pinterest account first (Pinterest page > Accounts)');
    return r;
  }
  const s = ref.trim().replace(/^@/, '');
  const rows = await sql<PinterestAccountRow[]>`
    SELECT * FROM pinterest_accounts
    WHERE (id::text = ${s} OR pinterest_user_id = ${s} OR lower(username) = lower(${s})) AND ${inWs('workspace_id')}
    ORDER BY (env = 'production') DESC LIMIT 1`;
  if (!rows[0]) throw new HttpError(404, `Pinterest account "${ref}" not found`);
  return rows[0];
}

/** Run an API call for an account; a rejected login marks the account so the user sees it. */
export async function withPinterest<T>(a: PinterestAccountRow, fn: (c: PinterestClient) => Promise<T>): Promise<T> {
  try {
    return await fn(pinterestClient(a));
  } catch (err) {
    if (err instanceof PinterestError && err.isAuthError) {
      await sql`UPDATE pinterest_accounts SET status = 'token_expired', status_message = ${err.message.slice(0, 500)}, updated_at = now() WHERE id = ${a.id}`;
      await emit({ type: 'pinterest.token_error', workspaceId: a.workspace_id, data: { pinterest_account_id: a.id, username: a.username, message: err.message } });
    }
    throw err;
  }
}

/** Same as withPinterest but turns Pinterest errors into readable HTTP errors for the API and MCP. */
export async function callPinterest<T>(a: PinterestAccountRow, fn: (c: PinterestClient) => Promise<T>): Promise<T> {
  try {
    return await withPinterest(a, fn);
  } catch (err) {
    if (err instanceof PinterestError) {
      const status = err.isRateLimit ? 429 : err.isAuthError ? 401 : err.status === 404 ? 404 : 400;
      throw new HttpError(status === 401 ? 400 : status, explainPinterestError(err, a.env));
    }
    throw err;
  }
}

// ---------------------------------------------------------------- connect

function tokenTimes(t: { expires_in?: number; refresh_token_expires_in?: number; refresh_token_expires_at?: number }) {
  const expires = t.expires_in ? new Date(Date.now() + t.expires_in * 1000) : null;
  const refreshExpires = t.refresh_token_expires_at
    ? new Date(t.refresh_token_expires_at * 1000)
    : t.refresh_token_expires_in
      ? new Date(Date.now() + t.refresh_token_expires_in * 1000)
      : null;
  return { expires, refreshExpires };
}

async function upsertPinterestAccount(p: {
  workspaceId: string;
  env: PinterestEnv;
  me: any;
  accessToken: string;
  refreshToken: string | null;
  expires: Date | null;
  refreshExpires: Date | null;
  scopes: string[];
}): Promise<PinterestAccountRow> {
  const me = p.me ?? {};
  const userId = String(me.id ?? '').trim();
  const username = String(me.username ?? '').trim();
  if (!userId || !username) throw new HttpError(400, 'Pinterest did not return the account profile');
  const rows = await sql<PinterestAccountRow[]>`
    INSERT INTO pinterest_accounts (workspace_id, env, pinterest_user_id, username, business_name, profile_image, account_type, website_url,
      follower_count, following_count, monthly_views, board_count, pin_count, access_token_enc, refresh_token_enc, token_expires_at,
      refresh_expires_at, scopes, status, status_message, last_synced_at)
    VALUES (${p.workspaceId}, ${p.env}, ${userId}, ${username}, ${me.business_name ?? null}, ${me.profile_image ?? null}, ${me.account_type ?? null},
      ${me.website_url ?? null}, ${me.follower_count ?? null}, ${me.following_count ?? null}, ${me.monthly_views ?? null}, ${me.board_count ?? null},
      ${me.pin_count ?? null}, ${encrypt(p.accessToken)}, ${p.refreshToken ? encrypt(p.refreshToken) : null}, ${p.expires}, ${p.refreshExpires},
      ${p.scopes}, 'active', NULL, now())
    ON CONFLICT (pinterest_user_id, env) DO UPDATE SET
      username = EXCLUDED.username, business_name = EXCLUDED.business_name, profile_image = EXCLUDED.profile_image,
      account_type = EXCLUDED.account_type, website_url = EXCLUDED.website_url, follower_count = EXCLUDED.follower_count,
      following_count = EXCLUDED.following_count, monthly_views = EXCLUDED.monthly_views, board_count = EXCLUDED.board_count,
      pin_count = EXCLUDED.pin_count, access_token_enc = EXCLUDED.access_token_enc,
      refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, pinterest_accounts.refresh_token_enc),
      token_expires_at = EXCLUDED.token_expires_at, refresh_expires_at = COALESCE(EXCLUDED.refresh_expires_at, pinterest_accounts.refresh_expires_at),
      scopes = EXCLUDED.scopes, status = 'active', status_message = NULL, last_synced_at = now(), updated_at = now()
    WHERE pinterest_accounts.workspace_id = EXCLUDED.workspace_id
    RETURNING *`;
  if (!rows[0]) throw new HttpError(409, `Pinterest account @${username} is already connected in another workspace. Remove it there first.`);
  return rows[0];
}

export async function connectPinterestWithCode(code: string, workspaceId: string, env: PinterestEnv): Promise<PinterestAccountRow> {
  const app = await getPinterestApp();
  if (!app) throw new HttpError(400, 'Add your Pinterest app ID and secret key in Settings first');
  let tok;
  try {
    tok = await exchangePinterestCode(env, app.appId, app.appSecret, code, urls().pinterestRedirectUrl);
  } catch (err) {
    throw new HttpError(400, `Pinterest did not accept the login: ${(err as Error).message}`);
  }
  const client = new PinterestClient(tok.access_token, env);
  let me;
  try {
    me = await client.me();
  } catch (err) {
    throw new HttpError(400, explainPinterestError(err, env));
  }
  const { expires, refreshExpires } = tokenTimes(tok);
  const row = await upsertPinterestAccount({
    workspaceId,
    env,
    me,
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token ?? null,
    expires,
    refreshExpires,
    scopes: String(tok.scope ?? '').split(/[\s,]+/).filter(Boolean),
  });
  await syncBoards(row).catch((err) => logger.warn({ err: err.message }, 'pinterest board sync failed'));
  return row;
}

/** Sandbox access token copied from the Pinterest app page (lasts 30 days, cannot be refreshed). */
export async function connectSandboxToken(rawToken: string): Promise<PinterestAccountRow> {
  const token = String(rawToken ?? '').trim();
  if (!/^[A-Za-z0-9._\-~+/=]{20,600}$/.test(token)) throw new HttpError(400, 'That does not look like a Pinterest access token');
  let me;
  try {
    me = await new PinterestClient(token, 'sandbox').me();
  } catch (err) {
    throw new HttpError(400, err instanceof PinterestError && err.isAuthError ? 'Pinterest sandbox did not accept this token. Generate a new sandbox token on your app page.' : explainPinterestError(err, 'sandbox'));
  }
  const row = await upsertPinterestAccount({
    workspaceId: requireWs(),
    env: 'sandbox',
    me,
    accessToken: token,
    refreshToken: null,
    expires: new Date(Date.now() + 30 * 86400_000),
    refreshExpires: null,
    scopes: [],
  });
  await syncBoards(row).catch((err) => logger.warn({ err: err.message }, 'pinterest board sync failed'));
  return row;
}

export async function syncPinterestAccount(id: string) {
  const a = await getPinterestAccount(id);
  const me = await callPinterest(a, (c) => c.me());
  await sql`
    UPDATE pinterest_accounts SET username = ${me.username ?? a.username}, business_name = ${me.business_name ?? null},
      profile_image = ${me.profile_image ?? null}, account_type = ${me.account_type ?? null}, website_url = ${me.website_url ?? null},
      follower_count = ${me.follower_count ?? null}, following_count = ${me.following_count ?? null}, monthly_views = ${me.monthly_views ?? null},
      board_count = ${me.board_count ?? null}, pin_count = ${me.pin_count ?? null}, status = 'active', status_message = NULL,
      last_synced_at = now(), updated_at = now()
    WHERE id = ${a.id}`;
  await syncBoards(await getPinterestAccount(id));
  return publicPinterestAccount(await getPinterestAccount(id));
}

export async function updatePinterestAccount(id: string, raw: unknown) {
  const p = z.object({ brand_notes: z.string().max(3000).optional() }).parse(raw ?? {});
  await getPinterestAccount(id);
  if (p.brand_notes !== undefined) await sql`UPDATE pinterest_accounts SET brand_notes = ${p.brand_notes}, updated_at = now() WHERE id = ${id}`;
  return publicPinterestAccount(await getPinterestAccount(id));
}

export async function deletePinterestAccount(id: string) {
  const a = await getPinterestAccount(id);
  const app = await getPinterestApp();
  if (app && a.refresh_token_enc) {
    await revokePinterestToken(a.env, app.appId, app.appSecret, decrypt(a.access_token_enc)).catch(() => {});
  }
  await sql`DELETE FROM pinterest_accounts WHERE id = ${a.id}`;
  return { ok: true };
}

export async function refreshPinterestAccountToken(id: string) {
  const [a] = await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE id = ${id}`;
  if (!a?.refresh_token_enc) return false;
  const app = await getPinterestApp();
  if (!app) return false;
  try {
    const tok = await refreshPinterestToken(a.env, app.appId, app.appSecret, decrypt(a.refresh_token_enc));
    const { expires, refreshExpires } = tokenTimes(tok);
    await sql`
      UPDATE pinterest_accounts SET access_token_enc = ${encrypt(tok.access_token)},
        refresh_token_enc = ${tok.refresh_token ? encrypt(tok.refresh_token) : a.refresh_token_enc},
        token_expires_at = ${expires}, refresh_expires_at = COALESCE(${refreshExpires}, refresh_expires_at),
        status = 'active', status_message = NULL, updated_at = now()
      WHERE id = ${a.id}`;
    return true;
  } catch (err: any) {
    if (err instanceof PinterestError && (err.status === 400 || err.status === 401)) {
      await sql`UPDATE pinterest_accounts SET status = 'token_expired', status_message = ${'Pinterest login expired: ' + err.message}, updated_at = now() WHERE id = ${a.id}`;
      await emit({ type: 'pinterest.token_error', workspaceId: a.workspace_id, data: { pinterest_account_id: a.id, username: a.username, message: err.message } });
    }
    throw err;
  }
}

registerJob('pinterest.refresh_tokens', async () => {
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM pinterest_accounts
      WHERE refresh_token_enc IS NOT NULL AND status <> 'disconnected'
        AND (token_expires_at IS NULL OR token_expires_at < now() + interval '7 days'
             OR (refresh_expires_at IS NOT NULL AND refresh_expires_at < now() + interval '14 days'))`;
    for (const r of rows) {
      try {
        await refreshPinterestAccountToken(r.id);
      } catch (err: any) {
        logger.warn({ pinterestAccountId: r.id, err: err.message }, 'pinterest token refresh failed');
      }
    }
    // Sandbox tokens pasted from the app page cannot be refreshed: flag them when they run out
    await sql`UPDATE pinterest_accounts SET status = 'token_expired', status_message = 'The sandbox token ran out (they last 30 days). Paste a new one.'
      WHERE refresh_token_enc IS NULL AND token_expires_at < now() AND status = 'active'`;
  } finally {
    await enqueue('pinterest.refresh_tokens', {}, { delayMs: 12 * 3600_000, dedupeKey: 'pinterest.refresh_tokens' });
  }
});

// ---------------------------------------------------------------- boards

export async function syncBoards(a: PinterestAccountRow) {
  const seen: string[] = [];
  let bookmark: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = await withPinterest(a, (c) => c.listBoards(bookmark));
    for (const b of r.items ?? []) {
      const id = String(b.id);
      seen.push(id);
      const image = b.media?.image_cover_url ?? b.media?.pin_thumbnail_urls?.[0] ?? null;
      await sql`
        INSERT INTO pinterest_boards (account_id, board_id, name, description, privacy, pin_count, follower_count, image_url, synced_at)
        VALUES (${a.id}, ${id}, ${String(b.name ?? id)}, ${b.description ?? null}, ${b.privacy ?? null}, ${b.pin_count ?? null},
          ${b.follower_count ?? null}, ${image}, now())
        ON CONFLICT (account_id, board_id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, privacy = EXCLUDED.privacy,
          pin_count = EXCLUDED.pin_count, follower_count = EXCLUDED.follower_count, image_url = EXCLUDED.image_url, synced_at = now()`;
    }
    bookmark = r.bookmark || undefined;
    if (!bookmark) break;
  }
  if (!bookmark) await sql`DELETE FROM pinterest_boards WHERE account_id = ${a.id} AND NOT (board_id = ANY(${seen}))`;
  return seen.length;
}

export async function listBoards(accountId: string, opts: { refresh?: boolean } = {}) {
  const a = await getPinterestAccount(accountId);
  const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pinterest_boards WHERE account_id = ${a.id}`;
  if (opts.refresh || n!.n === 0) {
    try {
      await syncBoards(a);
    } catch (err) {
      if (opts.refresh) throw new HttpError(400, explainPinterestError(err, a.env));
    }
  }
  return sql`SELECT * FROM pinterest_boards WHERE account_id = ${a.id} ORDER BY lower(name)`;
}

const boardInput = z.object({
  name: z.string().trim().min(1).max(180),
  description: z.string().max(500).optional(),
  privacy: z.enum(['PUBLIC', 'SECRET']).default('PUBLIC'),
});

export async function createBoard(accountId: string, raw: unknown) {
  const a = await getPinterestAccount(accountId);
  const b = boardInput.parse(raw ?? {});
  const created = await callPinterest(a, (c) => c.createBoard({ name: b.name, description: b.description || undefined, privacy: b.privacy }));
  await sql`
    INSERT INTO pinterest_boards (account_id, board_id, name, description, privacy, pin_count, follower_count)
    VALUES (${a.id}, ${String(created.id)}, ${String(created.name ?? b.name)}, ${created.description ?? b.description ?? null}, ${created.privacy ?? b.privacy}, 0, 0)
    ON CONFLICT (account_id, board_id) DO UPDATE SET name = EXCLUDED.name, synced_at = now()`;
  const [row] = await sql`SELECT * FROM pinterest_boards WHERE account_id = ${a.id} AND board_id = ${String(created.id)}`;
  return row;
}

/** Board by Pinterest id or (case-insensitive) name. Creates it when asked to and it does not exist. */
export async function resolveBoard(a: PinterestAccountRow, ref: string, opts: { create?: boolean } = {}) {
  const s = ref.trim();
  const find = () => sql<{ board_id: string; name: string }[]>`
    SELECT board_id, name FROM pinterest_boards WHERE account_id = ${a.id} AND (board_id = ${s} OR lower(name) = lower(${s})) LIMIT 1`;
  let [b] = await find();
  if (!b) {
    await syncBoards(a).catch(() => {});
    [b] = await find();
  }
  if (!b && opts.create && !/^\d+$/.test(s)) {
    const created: any = await createBoard(a.id, { name: s });
    return { board_id: created.board_id as string, name: created.name as string };
  }
  if (!b) throw new HttpError(404, `Board "${ref}" not found on @${a.username}. Pick one of the account's boards or create it first.`);
  return b;
}

// ---------------------------------------------------------------- Pins

export const PIN_MEDIA_TYPES = ['image', 'carousel', 'video'] as const;
export const AI_DISCLOSURES = ['AI_MODIFIED', 'SYNTHETIC_PERFORMER'] as const;

const pinFields = {
  board: z.string().trim().min(1).max(200).describe('Board id or name'),
  create_board_if_missing: z.boolean().optional(),
  board_section_id: z.string().regex(/^\d+$/).nullable().optional(),
  media_type: z.enum(PIN_MEDIA_TYPES),
  media_urls: z.array(z.string().url().max(2048)).min(1).max(5),
  cover_image_url: z.string().url().max(2048).nullable().optional(),
  title: z.string().max(100).default(''),
  description: z.string().max(800).default(''),
  link: z.string().url().max(2048).nullable().optional().or(z.literal('')),
  alt_text: z.string().max(500).nullable().optional(),
  ai_disclosure: z.array(z.enum(AI_DISCLOSURES)).max(2).default([]),
  keywords: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  scheduled_at: z.string().datetime({ offset: true }).nullable().optional(),
  draft: z.boolean().optional(),
  source: z.enum(['manual', 'ai', 'mcp']).optional(),
};

export const pinInputSchema = z.object({ account_id: z.string().uuid(), ...pinFields });

function checkMedia(i: { media_type: string; media_urls: string[] }, env: PinterestEnv) {
  if (i.media_type === 'carousel' && (i.media_urls.length < 2 || i.media_urls.length > 5)) throw new HttpError(400, 'A carousel Pin needs 2 to 5 images');
  if (i.media_type !== 'carousel' && i.media_urls.length !== 1) throw new HttpError(400, 'This Pin type takes exactly one media URL');
  if (i.media_type === 'video' && env === 'sandbox') {
    throw new HttpError(400, "Pinterest's sandbox does not support video Pins. Use an image or carousel Pin to test, or a production account once your app has Standard access.");
  }
  if (i.media_type !== 'video' && i.media_urls.some((u) => /\.(mp4|mov|m4v|webm)(\?|$)/i.test(u))) throw new HttpError(400, 'Pick the video Pin type for video files');
}

export async function listPins(opts: { accountId?: string; status?: string; from?: string; to?: string; limit?: number } = {}) {
  const from = opts.from ? new Date(opts.from) : null;
  const to = opts.to ? new Date(opts.to) : null;
  if ((from && isNaN(from.getTime())) || (to && isNaN(to.getTime()))) throw new HttpError(400, 'from and to must be dates');
  const rows = await sql`
    SELECT p.*, a.username AS account_username, a.env AS account_env,
      s.impressions, s.saves, s.pin_clicks, s.outbound_clicks
    FROM pinterest_pins p JOIN pinterest_accounts a ON a.id = p.account_id
    LEFT JOIN pinterest_pin_stats s ON s.account_id = p.account_id AND s.pin_id = p.pinterest_pin_id
    WHERE ${inWs('p.workspace_id')}
      AND (${opts.accountId ?? null}::uuid IS NULL OR p.account_id = ${opts.accountId ?? null}::uuid)
      AND (${opts.status ?? null}::text IS NULL OR p.status = ${opts.status ?? null})
      AND (${from}::timestamptz IS NULL OR p.scheduled_at >= ${from})
      AND (${to}::timestamptz IS NULL OR p.scheduled_at < ${to})
    ORDER BY p.scheduled_at DESC LIMIT ${Math.min(Math.max(opts.limit ?? 300, 1), 1000)}`;
  for (const r of rows as any[]) for (const k of ['impressions', 'saves', 'pin_clicks', 'outbound_clicks']) if (r[k] != null) r[k] = Number(r[k]);
  return rows;
}

export async function getPin(id: string) {
  const [r] = await sql`SELECT p.*, a.username AS account_username, a.env AS account_env FROM pinterest_pins p JOIN pinterest_accounts a ON a.id = p.account_id
    WHERE p.id = ${id} AND ${inWs('p.workspace_id')}`;
  if (!r) throw new HttpError(404, 'Pin not found');
  return r;
}

async function queuePublish(id: string, when: Date) {
  await enqueue('pinterest.publish', { pinId: id }, { runAt: when, maxAttempts: 3, dedupeKey: `pin:${id}` });
  // a job already waiting for this Pin keeps its place in the queue: move it to the new time
  await sql`UPDATE jobs SET run_at = ${when} WHERE dedupe_key = ${`pin:${id}`} AND status = 'pending'`;
}

export async function createPin(raw: unknown) {
  const p = pinInputSchema.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid Pin', p.error.issues.slice(0, 10));
  const i = p.data;
  const a = await getPinterestAccount(i.account_id);
  checkMedia(i, a.env);
  const board = await resolveBoard(a, i.board, { create: i.create_board_if_missing });
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date();
  const status = i.draft ? 'draft' : 'scheduled';
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO pinterest_pins (workspace_id, account_id, board_id, board_name, board_section_id, media_type, media_urls, cover_image_url, title,
      description, link, alt_text, ai_disclosure, keywords, scheduled_at, status, source)
    VALUES (${a.workspace_id}, ${a.id}, ${board.board_id}, ${board.name}, ${i.board_section_id ?? null}, ${i.media_type}, ${i.media_urls},
      ${i.cover_image_url ?? null}, ${i.title}, ${i.description}, ${i.link || null}, ${i.alt_text ?? null}, ${i.ai_disclosure}, ${i.keywords},
      ${when}, ${status}, ${i.source ?? 'manual'})
    RETURNING id`;
  if (status === 'scheduled') await queuePublish(row!.id, when);
  return getPin(row!.id);
}

const pinPatch = z.object({
  board: pinFields.board.optional(),
  board_section_id: pinFields.board_section_id,
  media_type: z.enum(PIN_MEDIA_TYPES).optional(),
  media_urls: pinFields.media_urls.optional(),
  cover_image_url: pinFields.cover_image_url,
  title: z.string().max(100).optional(),
  description: z.string().max(800).optional(),
  link: pinFields.link,
  alt_text: pinFields.alt_text,
  ai_disclosure: z.array(z.enum(AI_DISCLOSURES)).max(2).optional(),
  keywords: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  scheduled_at: z.string().datetime({ offset: true }).optional(),
  draft: z.boolean().optional(),
});

export async function updatePin(id: string, raw: unknown) {
  const cur: any = await getPin(id);
  if (!['draft', 'scheduled', 'failed', 'cancelled'].includes(cur.status)) throw new HttpError(409, 'Only drafts and scheduled, failed or cancelled Pins can be changed');
  const p = pinPatch.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid Pin', p.error.issues.slice(0, 10));
  const i = p.data;
  const a = await getPinterestAccount(cur.account_id);
  const media_type = i.media_type ?? cur.media_type;
  const media_urls = i.media_urls ?? cur.media_urls;
  checkMedia({ media_type, media_urls }, a.env);
  const board = i.board ? await resolveBoard(a, i.board) : { board_id: cur.board_id, name: cur.board_name };
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date(cur.scheduled_at);
  const status = i.draft === true ? 'draft' : i.draft === false || cur.status !== 'draft' ? 'scheduled' : 'draft';
  const mediaChanged = media_type !== cur.media_type || JSON.stringify(media_urls) !== JSON.stringify(cur.media_urls);
  await sql`
    UPDATE pinterest_pins SET board_id = ${board.board_id}, board_name = ${board.name},
      board_section_id = ${i.board_section_id === undefined ? cur.board_section_id : i.board_section_id},
      media_type = ${media_type}, media_urls = ${media_urls},
      cover_image_url = ${i.cover_image_url === undefined ? cur.cover_image_url : i.cover_image_url},
      title = ${i.title ?? cur.title}, description = ${i.description ?? cur.description},
      link = ${i.link === undefined ? cur.link : i.link || null}, alt_text = ${i.alt_text === undefined ? cur.alt_text : i.alt_text},
      ai_disclosure = ${i.ai_disclosure ?? cur.ai_disclosure}, keywords = ${i.keywords ?? cur.keywords}, scheduled_at = ${when},
      status = ${status}, error = NULL, attempts = 0, media_upload_id = ${mediaChanged ? null : cur.media_upload_id}, updated_at = now()
    WHERE id = ${id}`;
  if (status === 'scheduled') await queuePublish(id, when);
  return getPin(id);
}

export async function cancelPin(id: string) {
  const r = await sql`UPDATE pinterest_pins SET status = 'cancelled', updated_at = now()
    WHERE id = ${id} AND status IN ('scheduled', 'draft') AND ${inWs('workspace_id')} RETURNING id`;
  if (!r.length) throw new HttpError(409, 'Only scheduled Pins and drafts can be cancelled');
  return getPin(id);
}

export async function retryPin(id: string) {
  const r = await sql`UPDATE pinterest_pins SET status = 'scheduled', error = NULL, attempts = 0, scheduled_at = now(), updated_at = now()
    WHERE id = ${id} AND status IN ('failed', 'cancelled') AND ${inWs('workspace_id')} RETURNING id`;
  if (!r.length) throw new HttpError(409, 'Only failed or cancelled Pins can be tried again');
  await queuePublish(id, new Date());
  return getPin(id);
}

/** Removes the row. A published Pin is deleted on Pinterest too only when asked. */
export async function deletePin(id: string, opts: { onPinterest?: boolean } = {}) {
  const p: any = await getPin(id);
  if (p.status === 'publishing') throw new HttpError(409, 'This Pin is being published right now. Try again in a minute.');
  if (opts.onPinterest && p.pinterest_pin_id) {
    const a = await getPinterestAccount(p.account_id);
    await callPinterest(a, (c) => c.deletePin(p.pinterest_pin_id));
  }
  await sql`DELETE FROM pinterest_pins WHERE id = ${id}`;
  return { ok: true };
}

const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;

/** Bytes of a video: igauto's own uploads are read from disk, other links are downloaded. */
export async function loadVideo(url: string): Promise<{ data: Buffer; mime: string; filename: string }> {
  const own = `${config.publicUrl}/media/`;
  if (url.startsWith(own)) {
    const name = path.basename(new URL(url).pathname);
    const data = await fs.readFile(path.join(config.uploadDir, name)).catch(() => {
      throw new Error('The uploaded video file is missing on the server');
    });
    return { data, mime: name.endsWith('.mov') ? 'video/quicktime' : 'video/mp4', filename: name };
  }
  await assertPublicUrl(url);
  const res = await fetch(url, { signal: AbortSignal.timeout(5 * 60_000), redirect: 'follow' });
  if (!res.ok) throw new Error(`Could not download the video (HTTP ${res.status})`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_VIDEO_BYTES) throw new Error('The video is larger than 2 GB');
  const data = Buffer.from(await res.arrayBuffer());
  const mime = (res.headers.get('content-type') ?? 'video/mp4').split(';')[0]!.trim();
  return { data, mime: mime.startsWith('video/') ? mime : 'video/mp4', filename: path.basename(new URL(url).pathname) || 'video.mp4' };
}

export function pinBody(p: any, mediaUploadId?: string | null) {
  const body: any = {
    board_id: p.board_id,
    title: p.title || undefined,
    description: p.description || undefined,
    link: p.link || undefined,
    alt_text: p.alt_text || undefined,
  };
  if (p.board_section_id) body.board_section_id = p.board_section_id;
  if (p.ai_disclosure?.length) body.ai_disclosures = { values: p.ai_disclosure };
  if (p.media_type === 'image') body.media_source = { source_type: 'image_url', url: p.media_urls[0] };
  else if (p.media_type === 'carousel') {
    body.media_source = { source_type: 'multiple_image_urls', items: p.media_urls.map((url: string) => ({ url, title: p.title || undefined, link: p.link || undefined })) };
  } else {
    body.media_source = p.cover_image_url
      ? { source_type: 'video_id', media_id: mediaUploadId, cover_image_url: p.cover_image_url }
      : { source_type: 'video_id', media_id: mediaUploadId, cover_image_key_frame_time: 1 };
  }
  return body;
}

export async function publishPin(pinId: string, attempt: number) {
  const [pin] = await sql`SELECT * FROM pinterest_pins WHERE id = ${pinId}`;
  if (!pin || !['scheduled', 'publishing'].includes(pin.status)) return;
  if (new Date(pin.scheduled_at).getTime() > Date.now() + 60_000) {
    // moved to a later time after this job was queued; the new job will publish it
    throw new RetryLater('not due yet', new Date(pin.scheduled_at).getTime() - Date.now());
  }
  const [a] = await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE id = ${pin.account_id}`;
  if (!a) return;
  await sql`UPDATE pinterest_pins SET status = 'publishing', attempts = attempts + 1, updated_at = now() WHERE id = ${pinId}`;
  try {
    let mediaId: string | null = pin.media_upload_id;
    if (pin.media_type === 'video') {
      if (!mediaId) {
        const reg = await withPinterest(a, (c) => c.registerVideoUpload());
        const video = await loadVideo(pin.media_urls[0]);
        await uploadVideoFile(reg.upload_url, reg.upload_parameters, video.data, video.mime, video.filename);
        mediaId = String(reg.media_id);
        await sql`UPDATE pinterest_pins SET media_upload_id = ${mediaId} WHERE id = ${pinId}`;
      }
      const st = await withPinterest(a, (c) => c.mediaStatus(mediaId!));
      if (st.status === 'failed') {
        await sql`UPDATE pinterest_pins SET media_upload_id = NULL WHERE id = ${pinId}`;
        throw new Error('Pinterest could not process the video (check the format: MP4 or MOV, 4 seconds to 15 minutes)');
      }
      if (st.status !== 'succeeded') {
        if (Date.now() - Math.max(new Date(pin.scheduled_at).getTime(), new Date(pin.created_at).getTime()) > 60 * 60_000) {
          throw new Error('Pinterest took longer than an hour to process the video');
        }
        await sql`UPDATE pinterest_pins SET status = 'scheduled' WHERE id = ${pinId}`;
        throw new RetryLater('video still processing', 20_000);
      }
    }
    const created = await withPinterest(a, (c) => c.createPin(pinBody(pin, mediaId)));
    const pinIdOnPinterest = String(created.id);
    const url = `https://www.pinterest.com/pin/${pinIdOnPinterest}/`;
    await sql`UPDATE pinterest_pins SET status = 'published', pinterest_pin_id = ${pinIdOnPinterest}, pin_url = ${url}, error = NULL,
      published_at = now(), updated_at = now() WHERE id = ${pinId}`;
    await emit({ type: 'pin.published', workspaceId: a.workspace_id, data: { pin_id: pinId, pinterest_pin_id: pinIdOnPinterest, url, sandbox: a.env === 'sandbox' } });
  } catch (err: any) {
    if (err instanceof RetryLater) throw err;
    const msg = explainPinterestError(err, a.env).slice(0, 1000);
    // No point retrying these: same answer every time
    const final = attempt >= 3 || (err instanceof PinterestError && (err.isTrialWriteBlocked || err.isAuthError || (err.status >= 400 && err.status < 500 && !err.isRateLimit)));
    logger.warn({ err: err.message, pinId }, 'pin publish failed');
    await sql`UPDATE pinterest_pins SET status = ${final ? 'failed' : 'scheduled'}, error = ${msg}, updated_at = now() WHERE id = ${pinId}`;
    if (final) {
      await emit({ type: 'pin.failed', workspaceId: a.workspace_id, data: { pin_id: pinId, error: msg } });
      return;
    }
    if (err instanceof PinterestError && err.isRateLimit) throw new RetryLater(msg, 15 * 60_000);
    throw err;
  }
}

registerJob('pinterest.publish', async ({ pinId }, job) => {
  await publishPin(pinId, job.attempts);
});

/** Pins per day for the calendar (scheduled time in the given time zone). */
export async function calendar(opts: { month: string; tz?: string; accountId?: string }) {
  if (!/^\d{4}-\d{2}$/.test(opts.month)) throw new HttpError(400, 'month must look like 2026-12');
  const tz = opts.tz && isValidTz(opts.tz) ? opts.tz : 'UTC';
  const rows = await sql`
    SELECT p.id, p.title, p.status, p.media_type, p.media_urls, p.board_name, p.scheduled_at, p.pin_url, a.username AS account_username,
      a.env AS account_env, to_char(p.scheduled_at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day
    FROM pinterest_pins p JOIN pinterest_accounts a ON a.id = p.account_id
    WHERE ${inWs('p.workspace_id')}
      AND (${opts.accountId ?? null}::uuid IS NULL OR p.account_id = ${opts.accountId ?? null}::uuid)
      AND to_char(p.scheduled_at AT TIME ZONE ${tz}, 'YYYY-MM') = ${opts.month}
    ORDER BY p.scheduled_at`;
  return { month: opts.month, timezone: tz, pins: rows };
}

export function isValidTz(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export { explainPinterestError };
