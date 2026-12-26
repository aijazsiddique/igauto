import { sql } from './db.js';
import { config } from './config.js';
import { decrypt, encrypt, randomToken } from './crypto.js';
import { HttpError } from './util/errors.js';

export async function getSetting<T = unknown>(key: string): Promise<T | undefined> {
  const rows = await sql<{ value: T }[]>`SELECT value FROM settings WHERE key = ${key}`;
  return rows[0]?.value;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await sql`
    INSERT INTO settings (key, value, updated_at) VALUES (${key}, ${sql.json(value as any)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

export interface MetaAppConfig {
  appId: string;
  appSecret: string;
  verifyToken: string;
  /** Facebook Login for Business configuration ID. When set, accounts connect through Unified login. */
  loginConfigId: string | null;
}

type StoredMetaApp = { appId: string; appSecretEnc: string; verifyToken: string; loginConfigId?: string | null };

let cache: { at: number; value: MetaAppConfig | null } | null = null;

export function invalidateMetaCache() {
  cache = null;
}

/** Returns Meta (Instagram) app credentials, decrypted, or null when not configured. */
export async function getMetaApp(): Promise<MetaAppConfig | null> {
  if (cache && Date.now() - cache.at < 10_000) return cache.value;
  const raw = await getSetting<StoredMetaApp>('meta_app');
  let value: MetaAppConfig | null = null;
  if (raw?.appId && raw.appSecretEnc) {
    value = { appId: raw.appId, appSecret: decrypt(raw.appSecretEnc), verifyToken: raw.verifyToken, loginConfigId: raw.loginConfigId || null };
  }
  cache = { at: Date.now(), value };
  return value;
}

export async function saveMetaApp(appId: string, appSecret: string | undefined, loginConfigId?: string | null): Promise<void> {
  const existing = await getSetting<StoredMetaApp>('meta_app');
  const appSecretEnc = appSecret ? encrypt(appSecret) : existing?.appSecretEnc;
  if (!appSecretEnc) throw new Error('App secret is required');
  await setSetting('meta_app', {
    appId,
    appSecretEnc,
    verifyToken: existing?.verifyToken ?? randomToken(24),
    loginConfigId: loginConfigId === undefined ? (existing?.loginConfigId ?? null) : loginConfigId || null,
  });
  invalidateMetaCache();
}

export async function rotateVerifyToken(): Promise<string> {
  const existing = await getSetting<any>('meta_app');
  const verifyToken = randomToken(24);
  await setSetting('meta_app', { ...(existing ?? {}), verifyToken });
  invalidateMetaCache();
  return verifyToken;
}

export interface PinterestAppConfig {
  appId: string;
  appSecret: string;
}

type StoredPinterestApp = { appId: string; appSecretEnc: string };

/** Pinterest developer app (App ID + secret key), or null when not configured. */
export async function getPinterestApp(): Promise<PinterestAppConfig | null> {
  const raw = await getSetting<StoredPinterestApp>('pinterest_app');
  if (!raw?.appId || !raw.appSecretEnc) return null;
  return { appId: raw.appId, appSecret: decrypt(raw.appSecretEnc) };
}

export async function savePinterestApp(appId: string, appSecret: string | undefined): Promise<void> {
  const existing = await getSetting<StoredPinterestApp>('pinterest_app');
  const appSecretEnc = appSecret ? encrypt(appSecret) : existing?.appSecretEnc;
  if (!appSecretEnc) throw new HttpError(400, 'App secret key is required');
  await setSetting('pinterest_app', { appId, appSecretEnc });
}

export async function clearPinterestApp(): Promise<void> {
  await sql`DELETE FROM settings WHERE key = 'pinterest_app'`;
}

export function urls() {
  return {
    webhookUrl: `${config.publicUrl}/webhooks/instagram`,
    oauthRedirectUrl: `${config.publicUrl}/oauth/instagram/callback`,
    deauthorizeUrl: `${config.publicUrl}/webhooks/instagram/deauthorize`,
    dataDeletionUrl: `${config.publicUrl}/webhooks/instagram/data-deletion`,
    mcpUrl: `${config.publicUrl}/mcp`,
    apiBase: `${config.publicUrl}/api/v1`,
    privacyUrl: `${config.publicUrl}/privacy`,
    termsUrl: `${config.publicUrl}/terms`,
    pinterestRedirectUrl: `${config.publicUrl}/oauth/pinterest/callback`,
  };
}
