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

export interface TikTokAppConfig {
  appId: string;
  secret: string;
  /** "TikTok account holder authorization URL" copied from the TikTok developer portal */
  authUrl: string | null;
  /** URL prefix property for igauto's /media/ address: what TikTok gave us to prove ownership */
  mediaProperty: { url: string; file_name: string | null; signature: string | null; status: 'pending' | 'verified' | 'failed'; checked_at: string; message?: string | null } | null;
  /** callback registered with TikTok per webhook event type */
  webhooks: Record<string, { url: string; at: string }>;
}

type StoredTikTokApp = { appId: string; secretEnc: string; authUrl?: string | null; mediaProperty?: TikTokAppConfig['mediaProperty']; webhooks?: TikTokAppConfig['webhooks'] };

/** TikTok for Business developer app (App ID + secret + authorization URL), or null when not configured. */
export async function getTikTokApp(): Promise<TikTokAppConfig | null> {
  const raw = await getSetting<StoredTikTokApp>('tiktok_app');
  if (!raw?.appId || !raw.secretEnc) return null;
  return { appId: raw.appId, secret: decrypt(raw.secretEnc), authUrl: raw.authUrl ?? null, mediaProperty: raw.mediaProperty ?? null, webhooks: raw.webhooks ?? {} };
}

export async function saveTikTokApp(patch: { appId?: string; secret?: string; authUrl?: string | null; mediaProperty?: TikTokAppConfig['mediaProperty']; webhooks?: TikTokAppConfig['webhooks'] }): Promise<void> {
  const existing = await getSetting<StoredTikTokApp>('tiktok_app');
  const appId = patch.appId ?? existing?.appId;
  const secretEnc = patch.secret ? encrypt(patch.secret) : existing?.secretEnc;
  if (!appId) throw new HttpError(400, 'App ID is required');
  if (!secretEnc) throw new HttpError(400, 'App secret is required');
  const changedApp = !!existing && existing.appId !== appId;
  await setSetting('tiktok_app', {
    appId,
    secretEnc,
    authUrl: patch.authUrl !== undefined ? patch.authUrl : (existing?.authUrl ?? null),
    // a different developer app has its own URL properties and webhooks
    mediaProperty: patch.mediaProperty !== undefined ? patch.mediaProperty : changedApp ? null : (existing?.mediaProperty ?? null),
    webhooks: patch.webhooks !== undefined ? patch.webhooks : changedApp ? {} : (existing?.webhooks ?? {}),
  });
}

export async function clearTikTokApp(): Promise<void> {
  await sql`DELETE FROM settings WHERE key = 'tiktok_app'`;
}

export interface YouTubeAppConfig {
  clientId: string;
  clientSecret: string;
  /** optional API key: used for public data (competitor channels) so it works before any channel is connected */
  apiKey: string | null;
  /** most Data API units a day that auto-replies and other background work may use (the project has 10,000) */
  dailyBudget: number;
}

type StoredYouTubeApp = { clientId: string; secretEnc: string; apiKeyEnc?: string | null; dailyBudget?: number };

/** Google Cloud OAuth client (Web application) for YouTube, or null when not configured. */
export async function getYouTubeApp(): Promise<YouTubeAppConfig | null> {
  const raw = await getSetting<StoredYouTubeApp>('youtube_app');
  if (!raw?.clientId || !raw.secretEnc) return null;
  return { clientId: raw.clientId, clientSecret: decrypt(raw.secretEnc), apiKey: raw.apiKeyEnc ? decrypt(raw.apiKeyEnc) : null, dailyBudget: raw.dailyBudget ?? 8000 };
}

export async function saveYouTubeApp(patch: { clientId?: string; clientSecret?: string; apiKey?: string | null; dailyBudget?: number }): Promise<void> {
  const existing = await getSetting<StoredYouTubeApp>('youtube_app');
  const clientId = patch.clientId ?? existing?.clientId;
  const secretEnc = patch.clientSecret ? encrypt(patch.clientSecret) : existing?.secretEnc;
  if (!clientId) throw new HttpError(400, 'Client ID is required');
  if (!secretEnc) throw new HttpError(400, 'Client secret is required');
  await setSetting('youtube_app', {
    clientId,
    secretEnc,
    apiKeyEnc: patch.apiKey === undefined ? (existing?.apiKeyEnc ?? null) : patch.apiKey ? encrypt(patch.apiKey) : null,
    dailyBudget: patch.dailyBudget ?? existing?.dailyBudget ?? 8000,
  });
}

export async function clearYouTubeApp(): Promise<void> {
  await sql`DELETE FROM settings WHERE key = 'youtube_app'`;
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
    // TikTok wants redirect URIs that end with a slash
    tiktokRedirectUrl: `${config.publicUrl}/oauth/tiktok/callback/`,
    tiktokWebhookUrl: `${config.publicUrl}/webhooks/tiktok`,
    tiktokMediaPrefix: `${config.publicUrl}/media/`,
    youtubeRedirectUrl: `${config.publicUrl}/oauth/youtube/callback`,
  };
}
