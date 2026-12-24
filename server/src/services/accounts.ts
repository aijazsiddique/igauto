import { sql } from '../db.js';
import { decrypt, encrypt } from '../crypto.js';
import { GraphError, IgClient, exchangeCode, exchangeLongLived, refreshLongLived } from '../graph.js';
import { getMetaApp, urls } from '../settings.js';
import { enqueue, registerJob } from '../jobs.js';
import { emit } from './events.js';
import { logger } from '../logger.js';
import { HttpError } from '../util/errors.js';

export interface IgAccountRow {
  id: string;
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
  const rows = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts ORDER BY created_at`;
  return rows.map(publicAccount);
}

export async function getAccount(id: string): Promise<IgAccountRow> {
  const rows = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE id = ${id}`;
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
    WHERE id::text = ${r} OR ig_id = ${r} OR lower(username) = lower(${r})
    LIMIT 1`;
  if (!rows[0]) throw new HttpError(404, `Instagram account "${ref}" not found`);
  return rows[0];
}

export function clientFor(a: IgAccountRow): IgClient {
  return new IgClient(a.ig_id, decrypt(a.access_token_enc));
}

/** Mark account unhealthy when a token error is returned by Graph */
export async function handleGraphError(a: IgAccountRow, err: unknown) {
  if (err instanceof GraphError && err.isAuthError) {
    await sql`UPDATE ig_accounts SET status = 'token_expired', status_message = ${err.message}, updated_at = now() WHERE id = ${a.id}`;
    await emit({ type: 'account.token_error', accountId: a.id, data: { message: err.message } });
  }
}

/** Complete OAuth: exchange code, fetch profile, store/update account, subscribe webhooks */
export async function connectWithCode(code: string): Promise<IgAccountRow> {
  const meta = await getMetaApp();
  if (!meta) throw new HttpError(400, 'Add your Meta app ID and secret in Settings first');
  const { oauthRedirectUrl } = urls();
  const short = await exchangeCode(meta.appId, meta.appSecret, oauthRedirectUrl, code.replace(/#_$/, ''));
  const long = await exchangeLongLived(meta.appSecret, short.access_token);
  const tmp = new IgClient('me', long.access_token);
  const me = await tmp.me();
  const igId = String(me.user_id ?? short.user_id);
  const scopes = Array.isArray(short.permissions)
    ? short.permissions
    : String(short.permissions ?? '').split(',').filter(Boolean);
  const expires = new Date(Date.now() + (long.expires_in ?? 60 * 86400) * 1000);
  const [row] = await sql<IgAccountRow[]>`
    INSERT INTO ig_accounts (ig_id, app_scoped_id, username, name, profile_picture_url, followers_count, media_count,
      account_type, access_token_enc, token_expires_at, scopes, status, status_message, last_synced_at)
    VALUES (${igId}, ${String(me.id ?? '')}, ${me.username}, ${me.name ?? null}, ${me.profile_picture_url ?? null},
      ${me.followers_count ?? null}, ${me.media_count ?? null}, ${me.account_type ?? null}, ${encrypt(long.access_token)},
      ${expires}, ${scopes}, 'active', NULL, now())
    ON CONFLICT (ig_id) DO UPDATE SET
      app_scoped_id = EXCLUDED.app_scoped_id, username = EXCLUDED.username, name = EXCLUDED.name,
      profile_picture_url = EXCLUDED.profile_picture_url, followers_count = EXCLUDED.followers_count,
      media_count = EXCLUDED.media_count, account_type = EXCLUDED.account_type,
      access_token_enc = EXCLUDED.access_token_enc, token_expires_at = EXCLUDED.token_expires_at,
      scopes = EXCLUDED.scopes, status = 'active', status_message = NULL, last_synced_at = now(), updated_at = now()
    RETURNING *`;
  await subscribeWebhooks(row!).catch((err) => logger.warn({ err: err.message }, 'webhook subscribe failed'));
  await emit({ type: 'account.connected', accountId: row!.id, data: { username: row!.username } });
  return (await getAccount(row!.id))!;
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
    const r = await refreshLongLived(decrypt(a.access_token_enc));
    const expires = new Date(Date.now() + (r.expires_in ?? 60 * 86400) * 1000);
    await sql`UPDATE ig_accounts SET access_token_enc = ${encrypt(r.access_token)}, token_expires_at = ${expires},
      status = 'active', status_message = NULL, updated_at = now() WHERE id = ${id}`;
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
}

export async function updateAccount(id: string, patch: { automation_enabled?: boolean }) {
  if (patch.automation_enabled !== undefined) {
    await sql`UPDATE ig_accounts SET automation_enabled = ${patch.automation_enabled}, updated_at = now() WHERE id = ${id}`;
  }
  return publicAccount(await getAccount(id));
}

export async function deleteAccount(id: string) {
  await sql`DELETE FROM ig_accounts WHERE id = ${id}`;
}

// Refresh tokens that expire within 10 days; runs daily.
registerJob('accounts.refresh_tokens', async () => {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM ig_accounts WHERE status <> 'disconnected'
      AND (token_expires_at IS NULL OR token_expires_at < now() + interval '10 days')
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
