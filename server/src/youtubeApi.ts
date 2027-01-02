import fs from 'node:fs';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { sql } from './db.js';
import { logger } from './logger.js';

/**
 * Small client for the YouTube Data API v3, the YouTube Analytics API v2 and Google OAuth 2.0.
 * Official APIs only, with OAuth tokens of the channel owner (or an API key for public data).
 *
 * Quota (developers.google.com/youtube/v3/determine_quota_cost, Jan 2027): since Jun 2026 videos.insert and search.list
 * have their own buckets (100 calls a day each by default); every other method shares 10,000 units a day.
 * List calls cost 1 unit, writes (update, comment, moderate, thumbnail, playlist item) 50. Quota resets at midnight Pacific.
 */

export const SCOPES = ['https://www.googleapis.com/auth/youtube.force-ssl', 'https://www.googleapis.com/auth/yt-analytics.readonly'];

export class YouTubeError extends Error {
  status: number;
  reason: string | null;
  body: any;
  constructor(message: string, status: number, reason: string | null, body: any) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.body = body;
  }
  /** Token expired, revoked or refused (401, invalid_grant) */
  get isAuthError() {
    return this.status === 401 || this.reason === 'invalid_grant' || this.reason === 'authError' || /invalid[_ ]credentials|token has been expired or revoked/i.test(this.message);
  }
  get isQuota() {
    return ['quotaExceeded', 'dailyLimitExceeded', 'uploadLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'].includes(this.reason ?? '') || this.status === 429;
  }
  get isScopeError() {
    return this.reason === 'insufficientPermissions' || /insufficient.*(scope|permission)/i.test(this.message);
  }
  /** Worth trying again later */
  get isTransient() {
    return this.status === 0 || this.status >= 500 || this.reason === 'rateLimitExceeded' || this.reason === 'userRateLimitExceeded' || this.reason === 'backendError';
  }
}

/** A readable sentence for the user */
export function explainYouTubeError(err: unknown): string {
  if (!(err instanceof YouTubeError)) return (err as Error)?.message ?? String(err);
  const r = err.reason ?? '';
  if (r === 'quotaExceeded' || r === 'dailyLimitExceeded') return 'Your Google Cloud project used up today\'s YouTube API quota (10,000 units). It resets at midnight Pacific time.';
  if (r === 'uploadLimitExceeded') return 'YouTube\'s daily upload limit for this channel or project was reached. Try again tomorrow.';
  if (r === 'youtubeSignupRequired') return 'This Google account has no YouTube channel yet. Create the channel on youtube.com first.';
  if (r === 'invalid_grant') return 'Google no longer accepts this login (it was revoked, expired, or the app is still in "Testing" where logins last 7 days). Reconnect the channel.';
  if (r === 'insufficientPermissions') return 'The channel login is missing a permission. Reconnect the channel and allow everything on Google\'s screen.';
  if (r === 'forbidden' && /thumbnail/i.test(err.message)) return 'YouTube refused the custom thumbnail. Custom thumbnails need a verified channel (youtube.com/verify).';
  if (r === 'commentsDisabled') return 'Comments are turned off on this video.';
  if (r === 'accessNotConfigured' || /has not been used in project|is disabled/i.test(err.message)) return 'The YouTube Data API (or YouTube Analytics API) is not turned on in your Google Cloud project. Enable it in APIs & Services > Library.';
  return `YouTube: ${err.message}`;
}

const TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------- quota accounting

export type QuotaBucket = 'shared' | 'uploads' | 'search';

/** Pacific date, as YouTube's quota day */
export function quotaDay(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export async function recordQuota(bucket: QuotaBucket, units: number) {
  if (!units) return;
  try {
    await sql`
      INSERT INTO youtube_quota (day, bucket, units, calls) VALUES (${quotaDay()}, ${bucket}, ${units}, 1)
      ON CONFLICT (day, bucket) DO UPDATE SET units = youtube_quota.units + EXCLUDED.units, calls = youtube_quota.calls + 1`;
  } catch (err: any) {
    logger.debug({ err: err.message }, 'youtube quota record failed');
  }
}

export async function quotaUsedToday(): Promise<Record<QuotaBucket, number>> {
  const rows = await sql<{ bucket: QuotaBucket; units: number }[]>`SELECT bucket, units FROM youtube_quota WHERE day = ${quotaDay()}`;
  const out: Record<QuotaBucket, number> = { shared: 0, uploads: 0, search: 0 };
  for (const r of rows) out[r.bucket] = r.units;
  return out;
}

/** Units per call (shared bucket unless noted) */
const COST: Record<string, [QuotaBucket, number]> = {
  'videos.insert': ['uploads', 1],
  'search.list': ['search', 1],
  'videos.update': ['shared', 50],
  'videos.delete': ['shared', 50],
  'thumbnails.set': ['shared', 50],
  'playlistItems.insert': ['shared', 50],
  'comments.insert': ['shared', 50],
  'commentThreads.insert': ['shared', 50],
  'comments.setModerationStatus': ['shared', 50],
  'comments.delete': ['shared', 50],
};
const costOf = (method: string): [QuotaBucket, number] => COST[method] ?? ['shared', 1];

// ---------------------------------------------------------------- HTTP

async function readBody(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

function errorFrom(status: number, body: any): YouTubeError {
  const e = body?.error;
  if (typeof e === 'string') return new YouTubeError(body.error_description ?? e, status, e, body); // OAuth errors
  const reason = e?.errors?.[0]?.reason ?? e?.status ?? null;
  const message = e?.message ?? (status ? `HTTP ${status}` : 'Unknown error');
  return new YouTubeError(String(message), status, reason ? String(reason) : null, body);
}

async function send(url: string, init: RequestInit & { timeoutMs?: number }): Promise<{ res: Response; body: any }> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS) } as any);
  } catch (err: any) {
    throw new YouTubeError(err?.name === 'TimeoutError' ? 'YouTube did not answer in time' : `Could not reach YouTube: ${err?.cause?.code ?? err?.message ?? err}`, 0, null, null);
  }
  const body = res.status === 204 ? {} : await readBody(res);
  if (!res.ok && res.status !== 308) throw errorFrom(res.status, body);
  return { res, body };
}

// ---------------------------------------------------------------- OAuth

export interface GoogleTokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

export function buildGoogleAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const u = new URL(`${config.googleAuthBase}/o/oauth2/v2/auth`);
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPES.join(' '));
  u.searchParams.set('access_type', 'offline'); // refresh token
  u.searchParams.set('prompt', 'consent select_account'); // always a refresh token, and the channel picker
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('state', state);
  return u.toString();
}

async function tokenCall(params: Record<string, string>): Promise<any> {
  const { body } = await send(`${config.googleTokenBase}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  return body;
}

export async function exchangeGoogleCode(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<GoogleTokenResponse> {
  return tokenCall({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code' });
}

export async function refreshGoogleToken(clientId: string, clientSecret: string, refreshToken: string): Promise<GoogleTokenResponse> {
  return tokenCall({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' });
}

export async function revokeGoogleToken(token: string): Promise<void> {
  await send(`${config.googleTokenBase}/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  }).catch(() => {});
}

// ---------------------------------------------------------------- client

type Q = Record<string, string | number | boolean | undefined | null>;

export const VIDEO_PARTS = 'snippet,contentDetails,statistics,status,liveStreamingDetails';

export class YouTubeClient {
  /** token = OAuth access token; or { apiKey } for public reads */
  constructor(private auth: { token: string } | { apiKey: string }) {}

  private url(base: string, path: string, q: Q = {}) {
    const u = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    if ('apiKey' in this.auth) u.searchParams.set('key', this.auth.apiKey);
    return u.toString();
  }

  private headers(extra: Record<string, string> = {}) {
    return 'token' in this.auth ? { authorization: `Bearer ${this.auth.token}`, ...extra } : extra;
  }

  async call(method: string, httpMethod: string, path: string, q: Q = {}, body?: unknown, base = config.youtubeApiBase): Promise<any> {
    const [bucket, units] = costOf(method);
    try {
      const r = await send(this.url(base, path, q), {
        method: httpMethod,
        headers: this.headers(body !== undefined ? { 'content-type': 'application/json' } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return r.body;
    } finally {
      // Google charges failed calls too (except some auth failures); counting them keeps the budget on the safe side
      if (base === config.youtubeApiBase || base === config.youtubeUploadBase) await recordQuota(bucket, units);
    }
  }

  // ---- channels, playlists, videos
  channels(q: Q) {
    return this.call('channels.list', 'GET', '/channels', { part: 'snippet,statistics,contentDetails,status', maxResults: 50, ...q });
  }
  playlistItems(playlistId: string, pageToken?: string, maxResults = 50) {
    return this.call('playlistItems.list', 'GET', '/playlistItems', { part: 'contentDetails,snippet,status', playlistId, maxResults, pageToken });
  }
  videos(ids: string[], part = VIDEO_PARTS) {
    return this.call('videos.list', 'GET', '/videos', { part, id: ids.join(','), maxResults: 50 });
  }
  updateVideo(part: string, resource: any) {
    return this.call('videos.update', 'PUT', '/videos', { part }, resource);
  }
  deleteVideo(id: string) {
    return this.call('videos.delete', 'DELETE', '/videos', { id });
  }
  myPlaylists(pageToken?: string) {
    return this.call('playlists.list', 'GET', '/playlists', { part: 'snippet,contentDetails,status', mine: true, maxResults: 50, pageToken });
  }
  addToPlaylist(playlistId: string, videoId: string) {
    return this.call('playlistItems.insert', 'POST', '/playlistItems', { part: 'snippet' }, { snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } });
  }
  categories(regionCode: string) {
    return this.call('videoCategories.list', 'GET', '/videoCategories', { part: 'snippet', regionCode });
  }
  search(q: Q) {
    return this.call('search.list', 'GET', '/search', { part: 'snippet', maxResults: 50, ...q });
  }

  // ---- comments
  commentThreads(q: Q) {
    return this.call('commentThreads.list', 'GET', '/commentThreads', { part: 'snippet,replies', maxResults: 100, textFormat: 'plainText', ...q });
  }
  commentReplies(parentId: string, pageToken?: string) {
    return this.call('comments.list', 'GET', '/comments', { part: 'snippet', parentId, maxResults: 100, textFormat: 'plainText', pageToken });
  }
  reply(parentId: string, text: string) {
    return this.call('comments.insert', 'POST', '/comments', { part: 'snippet' }, { snippet: { parentId, textOriginal: text } });
  }
  topLevelComment(videoId: string, text: string) {
    return this.call('commentThreads.insert', 'POST', '/commentThreads', { part: 'snippet' }, { snippet: { videoId, topLevelComment: { snippet: { textOriginal: text } } } });
  }
  setModeration(ids: string[], moderationStatus: 'published' | 'heldForReview' | 'rejected', banAuthor = false) {
    return this.call('comments.setModerationStatus', 'POST', '/comments/setModerationStatus', { id: ids.join(','), moderationStatus, banAuthor: moderationStatus === 'rejected' && banAuthor ? true : undefined });
  }
  deleteComment(id: string) {
    return this.call('comments.delete', 'DELETE', '/comments', { id });
  }

  // ---- thumbnails (simple media upload)
  async setThumbnail(videoId: string, file: string, mime: string) {
    const [bucket, units] = costOf('thumbnails.set');
    const size = fs.statSync(file).size;
    try {
      const { body } = await send(this.url(config.youtubeUploadBase, '/thumbnails/set', { videoId, uploadType: 'media' }), {
        method: 'POST',
        headers: this.headers({ 'content-type': mime, 'content-length': String(size) }),
        body: Readable.toWeb(fs.createReadStream(file)) as any,
        duplex: 'half',
        timeoutMs: 5 * 60_000,
      } as any);
      return body;
    } finally {
      await recordQuota(bucket, units);
    }
  }

  // ---- resumable video upload (videos.insert)
  /** Start an upload session. Returns the session URL to send the bytes to. */
  async startUpload(resource: any, opts: { size: number; mime: string; notifySubscribers: boolean; parts: string }) {
    const [bucket, units] = costOf('videos.insert');
    try {
      const { res } = await send(
        this.url(config.youtubeUploadBase, '/videos', { uploadType: 'resumable', part: opts.parts, notifySubscribers: opts.notifySubscribers ? undefined : false }),
        {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(opts.size), 'x-upload-content-type': opts.mime }),
          body: JSON.stringify(resource),
        },
      );
      const loc = res.headers.get('location');
      if (!loc) throw new YouTubeError('YouTube did not return an upload address', res.status, null, null);
      return loc;
    } finally {
      await recordQuota(bucket, units);
    }
  }

  /** Ask an upload session how far it got: { done: video } or { next: byte offset to send next } */
  async uploadStatus(sessionUrl: string, total: number): Promise<{ done?: any; next?: number }> {
    const { res, body } = await send(sessionUrl, { method: 'PUT', headers: this.headers({ 'content-range': `bytes */${total}`, 'content-length': '0' }) });
    if (res.status === 200 || res.status === 201) return { done: body };
    const range = res.headers.get('range');
    const m = range?.match(/bytes=0-(\d+)/);
    return { next: m ? Number(m[1]) + 1 : 0 };
  }

  /** Send one chunk [start, end] (inclusive). Returns the video when YouTube has the whole file. */
  async uploadChunk(sessionUrl: string, file: string, start: number, end: number, total: number, mime: string): Promise<{ done?: any; next?: number }> {
    const len = end - start + 1;
    const { res, body } = await send(sessionUrl, {
      method: 'PUT',
      headers: this.headers({ 'content-type': mime, 'content-length': String(len), 'content-range': `bytes ${start}-${end}/${total}` }),
      body: Readable.toWeb(fs.createReadStream(file, { start, end })) as any,
      duplex: 'half',
      timeoutMs: 20 * 60_000,
    } as any);
    if (res.status === 200 || res.status === 201) return { done: body };
    const range = res.headers.get('range');
    const m = range?.match(/bytes=0-(\d+)/);
    return { next: m ? Number(m[1]) + 1 : start };
  }

  // ---- analytics
  report(q: Q) {
    return this.call('analytics.reports.query', 'GET', '/reports', { ids: 'channel==MINE', ...q }, undefined, config.youtubeAnalyticsBase);
  }
}

/** Analytics rows as objects keyed by column name */
export function reportRows(r: any): Record<string, any>[] {
  const cols: string[] = (r?.columnHeaders ?? []).map((c: any) => String(c.name));
  return (r?.rows ?? []).map((row: any[]) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

/** ISO 8601 duration (PT1H2M3S, P1DT2H) to seconds */
export function parseDuration(iso: string | null | undefined): number | null {
  const m = String(iso ?? '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
  if (!m) return null;
  return Math.round(Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0));
}

export const bestThumb = (t: any): string | null => t?.maxres?.url ?? t?.standard?.url ?? t?.high?.url ?? t?.medium?.url ?? t?.default?.url ?? null;
