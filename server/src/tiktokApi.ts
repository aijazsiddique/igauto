import { config } from './config.js';

/**
 * Small client for TikTok API for Business v1.3, Accounts API (official API, OAuth tokens of TikTok account holders).
 * Every response is { code, message, request_id, data }; code 0 means success.
 * TikTok ids (comment, video, item) can be 64-bit numbers, so numbers with 16+ digits are read as strings.
 */

export class TikTokError extends Error {
  status: number;
  code: number | null;
  requestId: string | null;
  body: any;
  constructor(message: string, status: number, code: number | null, body: any) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
    this.requestId = body?.request_id ?? null;
  }
  /** Token expired or revoked (TikTok return codes 40104 / 40105) */
  get isAuthError() {
    return this.status === 401 || this.code === 40104 || this.code === 40105 || /access[_ ]?token.*(invalid|expired|empty)|token (is )?(invalid|expired)|auth_removed/i.test(this.message);
  }
  /** The token is fine but lacks a permission scope (40001) */
  get isScopeError() {
    return this.code === 40001 || /scope|permission/i.test(this.message);
  }
  /** TikTok return code 40100: too many requests */
  get isRateLimit() {
    return this.status === 429 || this.code === 40100 || /rate limit|too many requests|frequency/i.test(this.message);
  }
}

/** Parse JSON keeping 16+ digit integers as strings (TikTok comment and video ids do not fit in a JS number). */
export function parseJsonSafe(text: string): any {
  // walk the text and quote long integers that are outside strings
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < n && /[0-9.eE+-]/.test(text[j]!)) j++;
      const num = text.slice(i, j);
      out += /^-?\d{16,}$/.test(num) ? `"${num}"` : num;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return JSON.parse(out);
}

const TIMEOUT_MS = 30_000;

async function send(url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err: any) {
    throw new TikTokError(err?.name === 'TimeoutError' ? 'TikTok did not answer in time' : `Could not reach TikTok: ${err?.message ?? err}`, 0, null, null);
  }
  const text = await res.text();
  let body: any;
  try {
    body = text ? parseJsonSafe(text) : {};
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  const code = typeof body?.code === 'number' ? body.code : null;
  if (!res.ok || (code !== null && code !== 0)) {
    const msg = body?.message ?? body?.error_description ?? body?.error ?? `HTTP ${res.status}`;
    throw new TikTokError(String(msg), res.status, code, body);
  }
  return body?.data ?? {};
}

function qs(params: Record<string, unknown>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    u.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}

const base = () => config.tiktokApiBase;

/** Calls that use the developer app id + secret (no user token) */
export async function appPost(path: string, body: Record<string, unknown>) {
  return send(`${base()}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

export interface TikTokTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  open_id: string;
  scope?: string;
  token_type?: string;
}

export async function exchangeTikTokCode(appId: string, secret: string, authCode: string, redirectUri: string): Promise<TikTokTokenResponse> {
  return appPost('/tt_user/oauth2/token/', { client_id: appId, client_secret: secret, grant_type: 'authorization_code', auth_code: authCode, redirect_uri: redirectUri });
}

export async function refreshTikTokToken(appId: string, secret: string, refreshToken: string): Promise<TikTokTokenResponse> {
  return appPost('/tt_user/oauth2/refresh_token/', { client_id: appId, client_secret: secret, grant_type: 'refresh_token', refresh_token: refreshToken });
}

export async function revokeTikTokToken(appId: string, secret: string, accessToken: string) {
  return appPost('/tt_user/oauth2/revoke/', { client_id: appId, client_secret: secret, access_token: accessToken });
}

/** Fields of /business/get/ by scope. Demographics need 100+ followers. */
export const PROFILE_FIELDS = ['username', 'display_name', 'profile_image', 'bio_description', 'profile_deep_link', 'is_verified', 'is_business_account', 'has_advanced_access', 'followers_count', 'following_count', 'total_likes', 'videos_count'];
export const AUDIENCE_FIELDS = ['audience_ages', 'audience_genders', 'audience_countries', 'audience_cities'];
export const DAILY_FIELDS = ['video_views', 'unique_video_views', 'profile_views', 'likes', 'comments', 'shares', 'followers_count', 'daily_total_followers', 'daily_new_followers', 'daily_lost_followers', 'engaged_audience', 'audience_activity', 'bio_link_clicks', 'phone_number_clicks', 'lead_submissions', 'app_download_clicks', 'email_clicks', 'address_clicks'];
export const VIDEO_BASIC_FIELDS = ['item_id', 'media_type', 'is_ai_generated', 'thumbnail_url', 'share_url', 'embed_url', 'caption', 'video_duration', 'likes', 'comments', 'shares', 'favorites', 'create_time', 'reach', 'video_views'];
export const VIDEO_INSIGHT_FIELDS = ['total_time_watched', 'average_time_watched', 'full_video_watched_rate', 'new_followers', 'video_view_retention', 'impression_sources', 'audience_genders', 'audience_countries', 'audience_cities', 'audience_types', 'engagement_likes'];
export const VIDEO_ADVANCED_FIELDS = ['profile_views', 'website_clicks', 'phone_number_clicks', 'lead_submissions', 'app_download_clicks', 'email_clicks', 'address_clicks'];

export class TikTokClient {
  constructor(private token: string, private businessId: string) {}

  private get(path: string, params: Record<string, unknown> = {}) {
    return send(`${base()}${path}${qs({ business_id: this.businessId, ...params })}`, { method: 'GET', headers: { 'Access-Token': this.token } });
  }
  private post(path: string, body: Record<string, unknown> = {}) {
    return send(`${base()}${path}`, {
      method: 'POST',
      headers: { 'Access-Token': this.token, 'content-type': 'application/json' },
      body: JSON.stringify({ business_id: this.businessId, ...body }),
    });
  }

  /** Account profile, stats, audience and (with dates) daily metrics */
  account(fields: string[], range?: { start_date: string; end_date: string }) {
    return this.get('/business/get/', { fields, ...(range ?? {}) });
  }
  videoList(opts: { fields: string[]; cursor?: string | number; max_count?: number; video_ids?: string[] }) {
    const filters = opts.video_ids?.length ? { video_ids: opts.video_ids } : undefined;
    return this.get('/business/video/list/', { fields: opts.fields, cursor: opts.cursor, max_count: opts.max_count ?? 20, filters });
  }
  videoSettings() {
    return this.get('/business/video/settings/');
  }
  publishVideo(body: { video_url: string; custom_thumbnail_url?: string; post_info: Record<string, unknown> }) {
    return this.post('/business/video/publish/', body);
  }
  publishPhoto(body: { photo_images: string[]; photo_cover_index?: number; post_info: Record<string, unknown> }) {
    return this.post('/business/photo/publish/', body);
  }
  publishStatus(publishId: string) {
    return this.get('/business/publish/status/', { publish_id: publishId });
  }
  listComments(videoId: string, opts: { cursor?: number; max_count?: number; include_replies?: boolean; status?: 'PUBLIC' | 'ALL'; sort_field?: string; sort_order?: string } = {}) {
    return this.get('/business/comment/list/', {
      video_id: videoId,
      cursor: opts.cursor,
      max_count: opts.max_count ?? 30,
      include_replies: opts.include_replies,
      status: opts.status ?? 'ALL',
      sort_field: opts.sort_field ?? 'create_time',
      sort_order: opts.sort_order ?? 'desc',
    });
  }
  listReplies(videoId: string, commentId: string, opts: { cursor?: number; max_count?: number } = {}) {
    return this.get('/business/comment/reply/list/', { video_id: videoId, comment_id: commentId, cursor: opts.cursor, max_count: opts.max_count ?? 30, status: 'ALL' });
  }
  createComment(videoId: string, text: string) {
    return this.post('/business/comment/create/', { video_id: videoId, text });
  }
  replyToComment(videoId: string, commentId: string, text: string) {
    return this.post('/business/comment/reply/create/', { video_id: videoId, comment_id: commentId, text });
  }
  likeComment(commentId: string, action: 'LIKE' | 'UNLIKE') {
    return this.post('/business/comment/like/', { comment_id: commentId, action });
  }
  hideComment(videoId: string, commentId: string, action: 'HIDE' | 'UNHIDE') {
    return this.post('/business/comment/hide/', { video_id: videoId, comment_id: commentId, action });
  }
  deleteComment(commentId: string) {
    return this.post('/business/comment/delete/', { comment_id: commentId });
  }
}

// ---------------------------------------------------------------- URL property (media hosting domain) and webhooks

export async function addUrlProperty(appId: string, secret: string, url: string, type: 1 | 2) {
  return appPost('/business/property/add/', { app_id: appId, secret, url_property_meta: { property_type: type, url } });
}
export async function verifyUrlProperty(appId: string, secret: string, url: string, type: 1 | 2) {
  return appPost('/business/property/verify/', { app_id: appId, secret, url_property_meta: { property_type: type, url } });
}
export async function listUrlProperties(appId: string, secret: string) {
  return send(`${base()}/business/property/list/${qs({ app_id: appId, secret })}`, { method: 'GET' });
}

export type WebhookEventType = 'VIDEO' | 'COMMENT';
export async function updateWebhook(appId: string, secret: string, eventType: WebhookEventType, callbackUrl: string) {
  return appPost('/business/webhook/update/', { app_id: appId, secret, event_type: eventType, callback_url: callbackUrl });
}

/** Turn TikTok's answer into something a person can act on */
export function explainTikTokError(err: unknown): string {
  if (!(err instanceof TikTokError)) return (err as Error)?.message ?? String(err);
  const m = err.message;
  if (err.isRateLimit) return `TikTok's rate limit was reached (40 calls a minute per account). Try again in a minute.`;
  if (/url_ownership|unverified|property/i.test(m)) return `TikTok needs the media address to be a verified URL property. Open Settings > TikTok app and press "Verify media address". (${m})`;
  if (err.isAuthError) return `The TikTok login is no longer valid. Reconnect the account on the TikTok page. (${m})`;
  if (/spam_risk_too_many_posts/i.test(m)) return 'TikTok limits how many posts an account can publish through apps in 24 hours (about 15). Try again tomorrow.';
  return `TikTok: ${m}${err.requestId ? ` (request ${err.requestId})` : ''}`;
}

/** Publish failure reasons from TikTok's post webhooks and status endpoint, in plain words */
export const PUBLISH_FAIL_REASONS: Record<string, string> = {
  file_format_check_failed: 'TikTok could not read the file format (use MP4, MOV or WebM video; JPG or WebP photos).',
  duration_check_failed: 'The video is too short or too long for this account (at least 3 seconds).',
  frame_rate_check_failed: 'The video frame rate must be between 23 and 60 FPS.',
  picture_size_check_failed: 'The video or photo is too small (at least 360 pixels on each side).',
  internal: 'TikTok had an internal error. Retrying usually works.',
  video_pull_failed: 'TikTok could not download the video from igauto. Check that the media address is verified and try again.',
  photo_pull_failed: 'TikTok could not download the photos from igauto. Check that the media address is verified and try again.',
  auth_removed: 'The TikTok account removed igauto\'s access. Reconnect it.',
  spam_risk_too_many_posts: 'The account reached TikTok\'s daily limit for posts made through apps.',
  spam_risk_user_banned_from_posting: 'TikTok has blocked this account from posting.',
  spam_risk_text: 'TikTok flagged the caption as spam. Change the caption and try again.',
  spam_risk: 'TikTok flagged this post as spam risk.',
  publish_cancelled: 'The post was cancelled on TikTok.',
};
