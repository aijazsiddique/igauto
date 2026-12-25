import { sql } from '../db.js';
import { decrypt, encrypt } from '../crypto.js';
import {
  type ApiHost,
  GraphError,
  IgClient,
  exchangeCode,
  exchangeCodeUnified,
  exchangeFbLongLived,
  exchangeLongLived,
  grantedPermissions,
  listUnifiedInstagramAccounts,
  refreshLongLived,
} from '../graph.js';
import { getMetaApp, urls } from '../settings.js';
import { enqueue, registerJob } from '../jobs.js';
import { emit } from './events.js';
import { logger } from '../logger.js';
import { HttpError } from '../util/errors.js';
import { inWs } from '../context.js';

export interface IgAccountRow {
  id: string;
  workspace_id: string;
  brand_notes: string;
  ig_id: string;
  app_scoped_id: string | null;
  username: string;
  name: string | null;
  profile_picture_url: string | null;
  followers_count: number | null;
  media_count: number | null;
  account_type: string | null;
  access_token_enc: string;
  token_expires_at: Date | null;
  api_host: ApiHost;
  scopes: string[];
  status: string;
  status_message: string | null;
  webhook_subscribed: boolean;
  automation_enabled: boolean;
  last_synced_at: Date | null;
  created_at: Date;
}

export const WEBHOOK_FIELDS = [
  'comments',
  'live_comments',
  'messages',
  'messaging_postbacks',
  'messaging_referral',
  'messaging_seen',
  'message_reactions',
  'messaging_optins',
];

export function publicAccount(a: IgAccountRow) {
  const { access_token_enc: _t, ...rest } = a;
  return rest;
}

export async function listAccounts() {
  const rows = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE ${inWs('workspace_id')} ORDER BY created_at`;
  return rows.map(publicAccount);
}

export async function getAccount(id: string): Promise<IgAccountRow> {
  const rows = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!rows[0]) throw new HttpError(404, 'Account not found');
  return rows[0];
}

export async function findAccountByIgId(igId: string): Promise<IgAccountRow | undefined> {
  const rows = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE ig_id = ${igId} OR app_scoped_id = ${igId} LIMIT 1`;
  return rows[0];
}

/** Resolve an account by uuid, ig_id or @username */
export async function resolveAccount(ref: string): Promise<IgAccountRow> {
  const r = ref.replace(/^@/, '');
  const rows = await sql<IgAccountRow[]>`
    SELECT * FROM ig_accounts
    WHERE (id::text = ${r} OR ig_id = ${r} OR lower(username) = lower(${r})) AND ${inWs('workspace_id')}
    LIMIT 1`;
  if (!rows[0]) throw new HttpError(404, `Instagram account "${ref}" not found`);
  return rows[0];
}

export function clientFor(a: IgAccountRow): IgClient {
  return new IgClient(a.ig_id, decrypt(a.access_token_enc), a.api_host === 'facebook' ? 'facebook' : 'instagram');
}

/** Mark account unhealthy when a token error is returned by Graph */
export async function handleGraphError(a: IgAccountRow, err: unknown) {
  if (err instanceof GraphError && err.isAuthError) {
    await sql`UPDATE ig_accounts SET status = 'token_expired', status_message = ${err.message}, updated_at = now() WHERE id = ${a.id}`;
    await emit({ type: 'account.token_error', accountId: a.id, data: { message: err.message } });
  }
}

interface ProfileInput {
  igId: string;
  appScopedId: string;
  me: any;
  token: string;
  expires: Date | null;
  scopes: string[];
  host: ApiHost;
  workspaceId: string;
}

/** Thrown when an Instagram account is already connected in another workspace. */
export class OtherWorkspaceError extends HttpError {
  constructor(public username: string) {
    super(409, `@${username} is already connected in another workspace. Remove it there first.`);
  }
}

async function upsertAccount(p: ProfileInput): Promise<IgAccountRow> {
  const { me } = p;
  const rows = await sql<IgAccountRow[]>`
    INSERT INTO ig_accounts (workspace_id, ig_id, app_scoped_id, username, name, profile_picture_url, followers_count, media_count,
      account_type, access_token_enc, token_expires_at, scopes, api_host, status, status_message, last_synced_at)
    VALUES (${p.workspaceId}, ${p.igId}, ${p.appScopedId}, ${me.username}, ${me.name ?? null}, ${me.profile_picture_url ?? null},
      ${me.followers_count ?? null}, ${me.media_count ?? null}, ${me.account_type ?? null}, ${encrypt(p.token)},
      ${p.expires}, ${p.scopes}, ${p.host}, 'active', NULL, now())
    ON CONFLICT (ig_id) DO UPDATE SET
      app_scoped_id = EXCLUDED.app_scoped_id, username = EXCLUDED.username, name = EXCLUDED.name,
      profile_picture_url = EXCLUDED.profile_picture_url, followers_count = EXCLUDED.followers_count,
      media_count = EXCLUDED.media_count, account_type = EXCLUDED.account_type,
      access_token_enc = EXCLUDED.access_token_enc, token_expires_at = EXCLUDED.token_expires_at,
      scopes = EXCLUDED.scopes, api_host = EXCLUDED.api_host, status = 'active', status_message = NULL,
      last_synced_at = now(), updated_at = now()
    WHERE ig_accounts.workspace_id = EXCLUDED.workspace_id
    RETURNING *`;
  const row = rows[0];
  if (!row) throw new OtherWorkspaceError(String(me.username ?? p.igId));
  await subscribeWebhooks(row!).catch((err) => logger.warn({ err: err.message }, 'webhook subscribe failed'));
  await emit({ type: 'account.connected', accountId: row!.id, data: { username: row!.username } });
  const [fresh] = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE id = ${row.id}`;
  return fresh!;
}

export interface ConnectResult {
  accounts: IgAccountRow[];
  /** usernames that belong to another workspace and were left alone */
  skipped: string[];
}

/** Complete OAuth: exchange code, fetch profile(s), store/update account(s), subscribe webhooks */
export async function connectWithCode(code: string, workspaceId: string): Promise<ConnectResult> {
  const meta = await getMetaApp();
  if (!meta) throw new HttpError(400, 'Add your Meta app ID and secret in Settings first');
  const { oauthRedirectUrl } = urls();
  const cleanCode = code.replace(/#_$/, '');
  if (meta.loginConfigId) return connectUnified(meta.appId, meta.appSecret, oauthRedirectUrl, cleanCode, workspaceId);

  const short = await exchangeCode(meta.appId, meta.appSecret, oauthRedirectUrl, cleanCode);
  const long = await exchangeLongLived(meta.appSecret, short.access_token);
  const me = await new IgClient('me', long.access_token).me();
  const scopes = Array.isArray(short.permissions)
    ? short.permissions
    : String(short.permissions ?? '').split(',').filter(Boolean);
  const row = await upsertAccount({
    igId: String(me.user_id ?? short.user_id),
    appScopedId: String(me.id ?? ''),
    me,
    token: long.access_token,
    expires: new Date(Date.now() + (long.expires_in ?? 60 * 86400) * 1000),
    scopes,
    host: 'instagram',
    workspaceId,
  });
  return { accounts: [row], skipped: [] };
}

/** Unified login: one login can share several Instagram accounts; each is stored with the same token. */
async function connectUnified(appId: string, appSecret: string, redirectUri: string, code: string, workspaceId: string): Promise<ConnectResult> {
  let tok = await exchangeCodeUnified(appId, appSecret, redirectUri, code);
  // System user tokens come back without expires_in and never expire. User tokens are short-lived: make them 60-day.
  if (tok.expires_in && tok.expires_in < 7 * 86400) {
    tok = await exchangeFbLongLived(appId, appSecret, tok.access_token).catch(() => tok);
  }
  const expires = tok.expires_in ? new Date(Date.now() + tok.expires_in * 1000) : null;
  const igAccounts = await listUnifiedInstagramAccounts(tok.access_token);
  if (!igAccounts.length) {
    throw new HttpError(
      400,
      'Meta did not share any Instagram professional account with igauto. Connect again and select your Instagram account on the Meta screen.',
    );
  }
  const scopes = await grantedPermissions(tok.access_token);
  const rows: IgAccountRow[] = [];
  const skipped: string[] = [];
  for (const acc of igAccounts) {
    const me = await new IgClient(acc.id, tok.access_token, 'facebook').me();
    try {
      rows.push(
        await upsertAccount({ igId: acc.id, appScopedId: acc.id, me: { username: acc.username, ...me }, token: tok.access_token, expires, scopes, host: 'facebook', workspaceId }),
      );
    } catch (err) {
      // One Meta login can share accounts of several workspaces: connect the ones that are free, leave the rest alone.
      if (err instanceof OtherWorkspaceError) skipped.push(err.username);
      else throw err;
    }
  }
  if (!rows.length && skipped.length) throw new OtherWorkspaceError(skipped.join(', @'));
  return { accounts: rows, skipped };
}

export async function subscribeWebhooks(a: IgAccountRow) {
  try {
    await clientFor(a).subscribeWebhooks(WEBHOOK_FIELDS);
    await sql`UPDATE ig_accounts SET webhook_subscribed = true, updated_at = now() WHERE id = ${a.id}`;
  } catch (err) {
    await sql`UPDATE ig_accounts SET webhook_subscribed = false, status_message = ${'Webhook subscription failed: ' + (err as Error).message}, updated_at = now() WHERE id = ${a.id}`;
    await handleGraphError(a, err);
    throw err;
  }
}

export async function syncAccount(id: string) {
  const a = await getAccount(id);
  try {
    const me = await clientFor(a).me();
    await sql`
      UPDATE ig_accounts SET username = ${me.username}, name = ${me.name ?? null}, profile_picture_url = ${me.profile_picture_url ?? null},
        followers_count = ${me.followers_count ?? null}, media_count = ${me.media_count ?? null},
        account_type = ${me.account_type ?? null}, status = 'active', status_message = NULL, last_synced_at = now(), updated_at = now()
      WHERE id = ${id}`;
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
  return publicAccount(await getAccount(id));
}

export async function refreshToken(id: string) {
  const a = await getAccount(id);
  try {
    if (a.api_host === 'facebook') {
      // System user tokens (no expiry) need nothing. A 60-day user token can be extended while still valid.
      if (!a.token_expires_at) return;
      const meta = await getMetaApp();
      if (!meta) throw new HttpError(400, 'Meta app is not configured');
      const r = await exchangeFbLongLived(meta.appId, meta.appSecret, decrypt(a.access_token_enc));
      const expires = r.expires_in ? new Date(Date.now() + r.expires_in * 1000) : null;
      await sql`UPDATE ig_accounts SET access_token_enc = ${encrypt(r.access_token)}, token_expires_at = ${expires},
        status = 'active', status_message = NULL, updated_at = now() WHERE id = ${id}`;
      return;
    }
    const r = await refreshLongLived(decrypt(a.access_token_enc));
    const expires = new Date(Date.now() + (r.expires_in ?? 60 * 86400) * 1000);
    await sql`UPDATE ig_accounts SET access_token_enc = ${encrypt(r.access_token)}, token_expires_at = ${expires},
      status = 'active', status_message = NULL, updated_at = now() WHERE id = ${id}`;
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
}

export async function updateAccount(id: string, patch: { automation_enabled?: boolean; brand_notes?: string }) {
  await getAccount(id);
  if (patch.brand_notes !== undefined) {
    await sql`UPDATE ig_accounts SET brand_notes = ${String(patch.brand_notes).slice(0, 4000)}, updated_at = now() WHERE id = ${id}`;
  }
  if (patch.automation_enabled !== undefined) {
    await sql`UPDATE ig_accounts SET automation_enabled = ${patch.automation_enabled}, updated_at = now() WHERE id = ${id}`;
  }
  return publicAccount(await getAccount(id));
}

export async function deleteAccount(id: string) {
  await getAccount(id);
  await sql`DELETE FROM ig_accounts WHERE id = ${id}`;
}

// Refresh tokens that expire within 10 days; runs daily.
registerJob('accounts.refresh_tokens', async () => {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM ig_accounts WHERE status <> 'disconnected'
      AND ((token_expires_at IS NULL AND api_host = 'instagram') OR token_expires_at < now() + interval '10 days')
      AND created_at < now() - interval '1 day'`;
  for (const r of rows) {
    try {
      await refreshToken(r.id);
    } catch (err: any) {
      logger.warn({ accountId: r.id, err: err.message }, 'token refresh failed');
    }
  }
  await enqueue('accounts.refresh_tokens', {}, { delayMs: 24 * 3600_000, dedupeKey: 'accounts.refresh_tokens' });
});
