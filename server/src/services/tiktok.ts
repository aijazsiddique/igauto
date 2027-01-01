import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sql } from '../db.js';
import { config } from '../config.js';
import { decrypt, encrypt } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { inWs } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { getTikTokApp, saveTikTokApp, urls } from '../settings.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import {
  AUDIENCE_FIELDS,
  PROFILE_FIELDS,
  TikTokClient,
  TikTokError,
  TikTokTokenResponse,
  addUrlProperty,
  exchangeTikTokCode,
  explainTikTokError,
  refreshTikTokToken,
  revokeTikTokToken,
  updateWebhook,
  verifyUrlProperty,
} from '../tiktokApi.js';

/**
 * TikTok accounts connected through TikTok API for Business (Accounts API).
 * Access tokens last one day and refresh tokens one year, so tokens are refreshed often in the background.
 */

export interface TikTokAccountRow {
  id: string;
  workspace_id: string;
  open_id: string;
  username: string;
  display_name: string | null;
  profile_image: string | null;
  bio: string | null;
  profile_deep_link: string | null;
  is_business_account: boolean | null;
  has_advanced_access: boolean | null;
  is_verified: boolean | null;
  followers_count: number | null;
  following_count: number | null;
  total_likes: string | null;
  videos_count: number | null;
  audience: any;
  brand_notes: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  token_expires_at: Date | null;
  refresh_expires_at: Date | null;
  scopes: string[];
  status: string;
  status_message: string | null;
  post_tracking: boolean;
  automation_enabled: boolean;
  videos_synced_at: Date | null;
  insights_synced_at: Date | null;
  comments_checked_at: Date | null;
  last_synced_at: Date | null;
  created_at: Date;
}

export const WANTED_SCOPES = [
  'user.info.basic', 'user.info.username', 'user.info.stats', 'user.info.profile', 'user.account.type', 'user.insights',
  'video.list', 'video.insights', 'video.publish', 'video.upload', 'comment.list', 'comment.list.manage',
];

export function publicTikTokAccount(a: TikTokAccountRow) {
  const { access_token_enc: _a, refresh_token_enc: _r, ...rest } = a;
  const missing = WANTED_SCOPES.filter((s) => a.scopes.length && !a.scopes.includes(s));
  return { ...rest, missing_scopes: missing, profile_url: a.username ? `https://www.tiktok.com/@${a.username}` : null };
}

export async function listTikTokAccounts() {
  const rows = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE ${inWs('workspace_id')} ORDER BY created_at`;
  return rows.map(publicTikTokAccount);
}

export async function getTikTokAccount(id: string): Promise<TikTokAccountRow> {
  const [r] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'TikTok account not found');
  return r;
}

/** By uuid, open id or username (with or without @). With no ref: the workspace's first active account. */
export async function resolveTikTokAccount(ref?: string | null): Promise<TikTokAccountRow> {
  if (!ref) {
    const [r] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE ${inWs('workspace_id')} ORDER BY (status = 'active') DESC, created_at LIMIT 1`;
    if (!r) throw new HttpError(400, 'Connect a TikTok account first (TikTok page > Accounts)');
    return r;
  }
  const s = ref.trim().replace(/^@/, '');
  const [r] = await sql<TikTokAccountRow[]>`
    SELECT * FROM tiktok_accounts WHERE (id::text = ${s} OR open_id = ${s} OR lower(username) = lower(${s})) AND ${inWs('workspace_id')} LIMIT 1`;
  if (!r) throw new HttpError(404, `TikTok account "${ref}" not found`);
  return r;
}

// ---------------------------------------------------------------- tokens

function tokenTimes(t: TikTokTokenResponse) {
  return {
    expires: t.expires_in ? new Date(Date.now() + Number(t.expires_in) * 1000) : new Date(Date.now() + 86400_000),
    refreshExpires: t.refresh_token_expires_in ? new Date(Date.now() + Number(t.refresh_token_expires_in) * 1000) : null,
  };
}

const scopeList = (s?: string) => String(s ?? '').split(/[\s,]+/).filter(Boolean);

export async function refreshTikTokAccountToken(id: string): Promise<TikTokAccountRow> {
  const [a] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${id}`;
  if (!a) throw new HttpError(404, 'TikTok account not found');
  if (!a.refresh_token_enc) throw new HttpError(400, 'This TikTok login can not be refreshed. Reconnect the account.');
  const app = await getTikTokApp();
  if (!app) throw new HttpError(400, 'Add your TikTok app ID and secret in Settings > TikTok app first');
  try {
    const tok = await refreshTikTokToken(app.appId, app.secret, decrypt(a.refresh_token_enc));
    const { expires, refreshExpires } = tokenTimes(tok);
    const [row] = await sql<TikTokAccountRow[]>`
      UPDATE tiktok_accounts SET access_token_enc = ${encrypt(tok.access_token)},
        refresh_token_enc = ${tok.refresh_token ? encrypt(tok.refresh_token) : a.refresh_token_enc},
        token_expires_at = ${expires}, refresh_expires_at = COALESCE(${refreshExpires}, refresh_expires_at),
        scopes = ${tok.scope ? scopeList(tok.scope) : a.scopes},
        status = 'active', status_message = NULL, updated_at = now()
      WHERE id = ${a.id} RETURNING *`;
    return row!;
  } catch (err) {
    if (err instanceof TikTokError && err.status !== 0 && !err.isRateLimit) {
      await markTokenError(a, `TikTok login expired: ${err.message}`);
    }
    throw err;
  }
}

async function markTokenError(a: TikTokAccountRow, message: string) {
  await sql`UPDATE tiktok_accounts SET status = 'token_expired', status_message = ${message.slice(0, 500)}, updated_at = now() WHERE id = ${a.id}`;
  await emit({ type: 'tiktok.token_error', workspaceId: a.workspace_id, data: { tiktok_account_id: a.id, username: a.username, message } });
}

/** Run an API call for an account with a fresh token; a rejected login marks the account so the user sees it. */
export async function withTikTok<T>(a: TikTokAccountRow, fn: (c: TikTokClient) => Promise<T>): Promise<T> {
  let acc = a;
  const stale = (x: TikTokAccountRow) => !!x.refresh_token_enc && (!x.token_expires_at || new Date(x.token_expires_at).getTime() < Date.now() + 5 * 60_000);
  if (stale(acc)) {
    // the caller's row may be old: another call may have refreshed the token already
    const [fresh] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${acc.id}`;
    acc = fresh ?? acc;
    if (stale(acc)) acc = await refreshTikTokAccountToken(acc.id);
  }
  try {
    return await fn(new TikTokClient(decrypt(acc.access_token_enc), acc.open_id));
  } catch (err) {
    if (err instanceof TikTokError && err.isAuthError) {
      // one refresh + retry: the token may have been revoked early or expired in between
      if (acc.refresh_token_enc) {
        try {
          acc = await refreshTikTokAccountToken(acc.id);
          return await fn(new TikTokClient(decrypt(acc.access_token_enc), acc.open_id));
        } catch (err2) {
          if (err2 instanceof TikTokError && err2.isAuthError) await markTokenError(acc, err2.message);
          throw err2;
        }
      }
      await markTokenError(acc, err.message);
    }
    throw err;
  }
}

/** Same as withTikTok but turns TikTok errors into readable HTTP errors for the API and MCP. */
export async function callTikTok<T>(a: TikTokAccountRow, fn: (c: TikTokClient) => Promise<T>): Promise<T> {
  try {
    return await withTikTok(a, fn);
  } catch (err) {
    if (err instanceof TikTokError) throw new HttpError(err.isRateLimit ? 429 : 400, explainTikTokError(err));
    throw err;
  }
}

registerJob('tiktok.refresh_tokens', async () => {
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM tiktok_accounts
      WHERE refresh_token_enc IS NOT NULL AND status <> 'token_expired'
        AND (token_expires_at IS NULL OR token_expires_at < now() + interval '3 hours'
             OR (refresh_expires_at IS NOT NULL AND refresh_expires_at < now() + interval '30 days'))`;
    for (const r of rows) {
      try {
        await refreshTikTokAccountToken(r.id);
      } catch (err: any) {
        logger.warn({ tiktokAccountId: r.id, err: err.message }, 'tiktok token refresh failed');
      }
    }
  } finally {
    await enqueue('tiktok.refresh_tokens', {}, { delayMs: 30 * 60_000, dedupeKey: 'tiktok.refresh_tokens' });
  }
});

// ---------------------------------------------------------------- connect

/**
 * The authorization page for one TikTok login. Built from the "TikTok account holder authorization URL" the portal gives
 * (it already carries the app's client key, scopes and redirect URI); igauto adds its own state.
 */
export function buildTikTokAuthorizeUrl(authUrl: string, state: string): string {
  const u = new URL(authUrl);
  u.searchParams.set('state', state);
  return u.toString();
}

/** Accept only a real TikTok authorization address, so the login button can never send people somewhere else. */
export function checkAuthUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'Paste the whole "TikTok account holder authorization URL" from your app page (it starts with https://www.tiktok.com/...)');
  }
  const authHost = new URL(config.tiktokAuthBase).host;
  const okHost = u.host === authHost || u.hostname === 'tiktok.com' || u.hostname.endsWith('.tiktok.com');
  if (u.protocol !== (config.tiktokAuthBase.startsWith('http:') ? 'http:' : 'https:') || !okHost || !/auth\/authorize/.test(u.pathname)) {
    throw new HttpError(400, 'That is not a TikTok authorization URL. Copy "TikTok account holder authorization URL" from My Apps > App Detail > Basic Information.');
  }
  const redirect = u.searchParams.get('redirect_uri');
  if (redirect && redirect !== urls().tiktokRedirectUrl) {
    throw new HttpError(400, `This authorization URL sends people back to ${redirect}. In your TikTok app, set the redirect URL to ${urls().tiktokRedirectUrl} and copy the authorization URL again.`);
  }
  u.searchParams.delete('state');
  return u.toString();
}

export async function connectTikTokWithCode(authCode: string, workspaceId: string): Promise<TikTokAccountRow> {
  const app = await getTikTokApp();
  if (!app) throw new HttpError(400, 'Add your TikTok app ID and secret in Settings > TikTok app first');
  let tok: TikTokTokenResponse;
  try {
    tok = await exchangeTikTokCode(app.appId, app.secret, authCode, urls().tiktokRedirectUrl);
  } catch (err) {
    throw new HttpError(400, `TikTok did not accept the login: ${(err as Error).message}`);
  }
  if (!tok.open_id || !tok.access_token) throw new HttpError(400, 'TikTok did not return an account for this login');
  const { expires, refreshExpires } = tokenTimes(tok);
  const [row] = await sql<TikTokAccountRow[]>`
    INSERT INTO tiktok_accounts (workspace_id, open_id, access_token_enc, refresh_token_enc, token_expires_at, refresh_expires_at, scopes)
    VALUES (${workspaceId}, ${tok.open_id}, ${encrypt(tok.access_token)}, ${tok.refresh_token ? encrypt(tok.refresh_token) : null},
      ${expires}, ${refreshExpires}, ${scopeList(tok.scope)})
    ON CONFLICT (open_id) DO UPDATE SET
      access_token_enc = EXCLUDED.access_token_enc,
      refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, tiktok_accounts.refresh_token_enc),
      token_expires_at = EXCLUDED.token_expires_at, refresh_expires_at = COALESCE(EXCLUDED.refresh_expires_at, tiktok_accounts.refresh_expires_at),
      scopes = EXCLUDED.scopes, status = 'active', status_message = NULL, updated_at = now()
    WHERE tiktok_accounts.workspace_id = EXCLUDED.workspace_id
    RETURNING *`;
  if (!row) throw new HttpError(409, 'This TikTok account is already connected in another workspace. Remove it there first.');
  try {
    await syncProfile(row);
  } catch (err: any) {
    logger.warn({ err: err.message }, 'tiktok profile sync after connect failed');
  }
  const [fresh] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${row.id}`;
  await enqueue('tiktok.insights.sync', { accountId: row.id }, { delayMs: 5_000, dedupeKey: `tiktok.insights.sync:${row.id}` });
  return fresh!;
}

const int = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

/** Profile, counters and audience. Audience fields need 100+ followers, so they are asked separately and may be missing. */
export async function syncProfile(a: TikTokAccountRow) {
  const p: any = await withTikTok(a, (c) => c.account(PROFILE_FIELDS));
  let audience: any = null;
  try {
    const d: any = await withTikTok(a, (c) => c.account(AUDIENCE_FIELDS));
    audience = { ages: d.audience_ages ?? null, genders: d.audience_genders ?? null, countries: d.audience_countries ?? null, cities: d.audience_cities ?? null, at: new Date().toISOString() };
  } catch (err: any) {
    logger.info({ err: err.message }, 'tiktok audience not available');
  }
  await sql`
    UPDATE tiktok_accounts SET username = ${p.username ?? a.username ?? ''}, display_name = ${p.display_name ?? null},
      profile_image = ${p.profile_image ?? null}, bio = ${p.bio_description ?? null}, profile_deep_link = ${p.profile_deep_link ?? null},
      is_business_account = ${p.is_business_account ?? null}, has_advanced_access = ${p.has_advanced_access ?? null},
      is_verified = ${p.is_verified ?? null}, followers_count = ${int(p.followers_count)}, following_count = ${int(p.following_count)},
      total_likes = ${int(p.total_likes)}, videos_count = ${int(p.videos_count)},
      audience = COALESCE(${audience ? sql.json(audience) : null}, audience),
      status = 'active', status_message = NULL, last_synced_at = now(), updated_at = now()
    WHERE id = ${a.id}`;
}

export async function syncTikTokAccount(id: string) {
  const a = await getTikTokAccount(id);
  try {
    await syncProfile(a);
  } catch (err) {
    if (err instanceof TikTokError) throw new HttpError(400, explainTikTokError(err));
    throw err;
  }
  return publicTikTokAccount(await getTikTokAccount(id));
}

export async function updateTikTokAccount(id: string, raw: unknown) {
  const p = z.object({ brand_notes: z.string().max(3000).optional(), post_tracking: z.boolean().optional(), automation_enabled: z.boolean().optional() }).parse(raw ?? {});
  const a = await getTikTokAccount(id);
  await sql`
    UPDATE tiktok_accounts SET brand_notes = ${p.brand_notes ?? a.brand_notes}, post_tracking = ${p.post_tracking ?? a.post_tracking},
      automation_enabled = ${p.automation_enabled ?? a.automation_enabled}, updated_at = now()
    WHERE id = ${id}`;
  return publicTikTokAccount(await getTikTokAccount(id));
}

export async function deleteTikTokAccount(id: string) {
  const a = await getTikTokAccount(id);
  const app = await getTikTokApp();
  if (app) await revokeTikTokToken(app.appId, app.secret, decrypt(a.access_token_enc)).catch(() => {});
  await sql`DELETE FROM tiktok_accounts WHERE id = ${id}`;
  return { ok: true };
}

/** What this account may post right now: privacy options, disabled interactions, max video length. */
export async function publishSettings(id: string) {
  const a = await getTikTokAccount(id);
  const s: any = await callTikTok(a, (c) => c.videoSettings());
  return {
    account: a.username,
    privacy_level_options: s.privacy_level_options ?? [],
    comment_disabled: !!s.comment_disabled,
    duet_disabled: !!s.duet_disabled,
    stitch_disabled: !!s.stitch_disabled,
    max_video_post_duration_sec: s.max_video_post_duration_sec ?? null,
  };
}

// ---------------------------------------------------------------- app setup: media address and webhooks

/**
 * TikTok downloads posting media from igauto, and only from a verified "URL property".
 * igauto adds its /media/ address as a URL-prefix property, serves the verification file there and asks TikTok to check it.
 */
export async function verifyMediaAddress() {
  const app = await getTikTokApp();
  if (!app) throw new HttpError(400, 'Save your TikTok app ID and secret first');
  const url = urls().tiktokMediaPrefix;
  if (!url.startsWith('https://')) throw new HttpError(400, `TikTok only accepts https addresses; igauto runs at ${config.publicUrl}`);
  let prop = app.mediaProperty?.url === url ? app.mediaProperty : null;
  if (!prop?.file_name || !prop.signature) {
    try {
      const d: any = await addUrlProperty(app.appId, app.secret, url, 2);
      const info = d.url_property_info ?? {};
      prop = { url, file_name: info.file_name ?? null, signature: info.signature ?? null, status: info.property_status === 1 ? 'verified' : 'pending', checked_at: new Date().toISOString() };
    } catch (err) {
      // already added earlier (e.g. settings were reset): the verify call below returns the signature again
      if (!(err instanceof TikTokError) || !/exist|already|duplicate/i.test(err.message)) throw new HttpError(400, explainTikTokError(err));
      prop = { url, file_name: null, signature: null, status: 'pending', checked_at: new Date().toISOString() };
    }
    await saveTikTokApp({ mediaProperty: prop });
  }
  await writeVerificationFile(prop.file_name, prop.signature);
  try {
    const d: any = await verifyUrlProperty(app.appId, app.secret, url, 2);
    const info = d.url_property_info ?? {};
    prop = {
      url,
      file_name: info.file_name ?? prop.file_name,
      signature: info.signature ?? prop.signature,
      status: info.property_status === 1 ? 'verified' : 'failed',
      checked_at: new Date().toISOString(),
      message: info.property_status === 1 ? null : 'TikTok could not read the verification file yet. Press Verify again in a minute.',
    };
    if (prop.status !== 'verified' && prop.file_name && prop.signature) {
      // the property existed already: TikTok gave the file only now, so put it in place and check once more
      await writeVerificationFile(prop.file_name, prop.signature);
      const d2: any = await verifyUrlProperty(app.appId, app.secret, url, 2);
      if (d2.url_property_info?.property_status === 1) prop = { ...prop, status: 'verified', message: null };
    }
  } catch (err) {
    prop = { ...prop!, status: 'failed', checked_at: new Date().toISOString(), message: explainTikTokError(err) };
  }
  await saveTikTokApp({ mediaProperty: prop });
  return { url, status: prop!.status, file_url: prop!.file_name ? `${url}${prop!.file_name}` : null, message: prop!.message ?? null };
}

/** Put the verification file where igauto serves /media/ files, so TikTok can read <publicUrl>/media/<file_name>. */
async function writeVerificationFile(fileName: string | null, signature: string | null) {
  if (!fileName || !signature) return;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,120}$/.test(fileName)) throw new HttpError(400, `TikTok gave an unexpected file name: ${fileName.slice(0, 60)}`);
  await fs.mkdir(config.uploadDir, { recursive: true });
  await fs.writeFile(path.join(config.uploadDir, fileName), signature);
}

/** Register igauto's webhook address for post-publishing (VIDEO) and comment (COMMENT) events. */
export async function registerWebhooks() {
  const app = await getTikTokApp();
  if (!app) throw new HttpError(400, 'Save your TikTok app ID and secret first');
  const url = urls().tiktokWebhookUrl;
  if (!url.startsWith('https://')) throw new HttpError(400, `TikTok only sends webhooks to https addresses; igauto runs at ${config.publicUrl}`);
  const done: Record<string, { url: string; at: string }> = { ...app.webhooks };
  const errors: string[] = [];
  for (const type of ['VIDEO', 'COMMENT'] as const) {
    try {
      await updateWebhook(app.appId, app.secret, type, url);
      done[type] = { url, at: new Date().toISOString() };
    } catch (err) {
      errors.push(`${type}: ${explainTikTokError(err)}`);
    }
  }
  await saveTikTokApp({ webhooks: done });
  if (errors.length) throw new HttpError(400, `TikTok refused some webhooks. ${errors.join(' ')}`);
  return { url, events: Object.keys(done) };
}
