import { config } from './config.js';

export class GraphError extends Error {
  status: number;
  code?: number;
  subcode?: number;
  fbtraceId?: string;
  body: any;
  constructor(message: string, status: number, body: any) {
    super(message);
    this.status = status;
    this.body = body;
    this.code = body?.error?.code;
    this.subcode = body?.error?.error_subcode;
    this.fbtraceId = body?.error?.fbtrace_id;
  }
  /** OAuth/token problems */
  get isAuthError() {
    return this.code === 190 || this.status === 401;
  }
  /** Rate limit / throttling */
  get isRateLimit() {
    return [4, 17, 32, 613, 80002, 80006].includes(this.code ?? -1) || this.status === 429;
  }
  /** Outside the 24h messaging window or user not reachable */
  get isWindowError() {
    return this.code === 10 || this.subcode === 2534022 || this.subcode === 2018278 || this.code === 551;
  }
}

type Params = Record<string, string | number | boolean | undefined | null>;

function qs(params: Params): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
}

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!res.ok || body?.error) {
    const msg = body?.error?.message ?? body?.error_message ?? `HTTP ${res.status}`;
    throw new GraphError(msg, res.status, body);
  }
  return body;
}

const TIMEOUT_MS = 20_000;

/** 'instagram' = Instagram API with Instagram login (graph.instagram.com); 'facebook' = Unified login (graph.facebook.com) */
export type ApiHost = 'instagram' | 'facebook';

function baseFor(host: ApiHost) {
  return host === 'facebook' ? config.fbGraphBase : config.graphBase;
}

export async function graphRequest(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  token: string,
  opts: { params?: Params; body?: unknown; host?: ApiHost } = {},
): Promise<any> {
  const url = `${baseFor(opts.host ?? 'instagram')}/${config.graphVersion}/${path.replace(/^\//, '')}${qs(opts.params ?? {})}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return parse(res);
}

/** Graph client bound to one Instagram account token */
export class IgClient {
  constructor(public igId: string, private token: string, public host: ApiHost = 'instagram') {}

  get(path: string, params?: Params) {
    return graphRequest('GET', path, this.token, { params, host: this.host });
  }
  post(path: string, body?: unknown, params?: Params) {
    return graphRequest('POST', path, this.token, { body, params, host: this.host });
  }
  del(path: string, body?: unknown, params?: Params) {
    return graphRequest('DELETE', path, this.token, { body, params, host: this.host });
  }

  /** Profile of the connected account. Unified login has no /me for the Instagram account, so it reads /{ig-id}. */
  async me() {
    if (this.host === 'facebook') {
      const p = await this.get(this.igId, {
        fields: 'id,username,name,profile_picture_url,followers_count,follows_count,media_count',
      });
      return { ...p, user_id: p.id, account_type: 'BUSINESS' };
    }
    return this.get('me', {
      fields: 'user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count',
    });
  }

  sendMessage(recipient: { id: string } | { comment_id: string }, message: unknown, extra: Record<string, unknown> = {}) {
    return this.post(`${this.igId}/messages`, { recipient, message, ...extra });
  }

  sendSenderAction(igsid: string, action: 'typing_on' | 'typing_off' | 'mark_seen') {
    return this.post(`${this.igId}/messages`, { recipient: { id: igsid }, sender_action: action });
  }

  react(igsid: string, messageId: string, reaction = 'love') {
    return this.post(`${this.igId}/messages`, {
      recipient: { id: igsid },
      sender_action: 'react',
      payload: { message_id: messageId, reaction },
    });
  }

  userProfile(igsid: string) {
    return this.get(igsid, {
      fields: 'name,username,profile_pic,follower_count,is_user_follow_business,is_business_follow_user,is_verified_user',
    });
  }

  replyToComment(commentId: string, message: string) {
    return this.post(`${commentId}/replies`, undefined, { message });
  }

  /** Comment on one of the account's own posts (Instagram has no API to pin it). */
  commentOnMedia(mediaId: string, message: string) {
    return this.post(`${mediaId}/comments`, undefined, { message });
  }

  hideComment(commentId: string, hide: boolean) {
    return this.post(commentId, undefined, { hide });
  }

  deleteComment(commentId: string) {
    return this.del(commentId);
  }

  listMedia(limit = 25, after?: string) {
    return this.get(`${this.igId}/media`, {
      fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,comments_count,like_count',
      limit,
      after,
    });
  }

  getMedia(mediaId: string) {
    return this.get(mediaId, {
      fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,comments_count,like_count',
    });
  }

  listComments(mediaId: string, limit = 50, after?: string) {
    return this.get(`${mediaId}/comments`, {
      fields: 'id,text,timestamp,username,from,hidden,like_count,replies{id,text,timestamp,username,from}',
      limit,
      after,
    });
  }

  setIceBreakers(items: { question: string; payload: string }[]) {
    return this.post(`${this.igId}/messenger_profile`, {
      platform: 'instagram',
      ice_breakers: [{ call_to_actions: items }],
    });
  }

  getIceBreakers() {
    return this.get(`${this.host === 'facebook' ? this.igId : 'me'}/messenger_profile`, { fields: 'ice_breakers', platform: 'instagram' });
  }

  deleteIceBreakers() {
    return this.del(`${this.igId}/messenger_profile`, { fields: ['ice_breakers'], platform: 'instagram' });
  }

  subscribeWebhooks(fields: string[]) {
    return this.post(`${this.igId}/subscribed_apps`, undefined, { subscribed_fields: fields.join(',') });
  }

  // ---- Content publishing ----
  createContainer(params: Params) {
    return this.post(`${this.igId}/media`, undefined, params);
  }
  containerStatus(containerId: string) {
    return this.get(containerId, { fields: 'status_code,status' });
  }
  publishContainer(containerId: string) {
    return this.post(`${this.igId}/media_publish`, undefined, { creation_id: containerId });
  }
  publishingLimit() {
    return this.get(`${this.igId}/content_publishing_limit`, { fields: 'config,quota_usage' });
  }

  // ---- Insights ----
  accountInsights(metric: string, params: Params) {
    return this.get(`${this.igId}/insights`, { metric, ...params });
  }
  mediaInsights(mediaId: string, metric: string, params: Params = {}) {
    return this.get(`${mediaId}/insights`, { metric, ...params });
  }
}

// ---- OAuth (Instagram Business Login) ----

export const IG_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
  'instagram_business_content_publish',
  'instagram_business_manage_insights',
];

export function buildAuthorizeUrl(appId: string, redirectUri: string, state: string): string {
  return `${config.igOauthBase}/oauth/authorize${qs({
    enable_fb_login: 0,
    force_authentication: 1,
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: IG_SCOPES.join(','),
    state,
  })}`;
}

export async function exchangeCode(appId: string, appSecret: string, redirectUri: string, code: string) {
  const form = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code,
  });
  const res = await fetch(`${config.igApiBase}/oauth/access_token`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await parse(res);
  // Response may be {access_token, user_id, permissions} or {data:[{...}]}
  const d = Array.isArray(body?.data) ? body.data[0] : body;
  return d as { access_token: string; user_id: string | number; permissions?: string | string[] };
}

export async function exchangeLongLived(appSecret: string, shortToken: string) {
  const res = await fetch(
    `${config.graphBase}/access_token${qs({ grant_type: 'ig_exchange_token', client_secret: appSecret, access_token: shortToken })}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  return (await parse(res)) as { access_token: string; token_type: string; expires_in: number };
}

export async function refreshLongLived(token: string) {
  const res = await fetch(
    `${config.graphBase}/refresh_access_token${qs({ grant_type: 'ig_refresh_token', access_token: token })}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  return (await parse(res)) as { access_token: string; token_type: string; expires_in: number };
}

// ---- OAuth (Unified login: Facebook Login for Business with an Instagram-compatible configuration) ----

export function buildUnifiedAuthorizeUrl(appId: string, configId: string, redirectUri: string, state: string): string {
  return `${config.fbOauthBase}/${config.graphVersion}/dialog/oauth${qs({
    client_id: appId,
    config_id: configId,
    redirect_uri: redirectUri,
    response_type: 'code',
    override_default_response_type: 'true',
    prompt: 'login',
    state,
  })}`;
}

export async function exchangeCodeUnified(appId: string, appSecret: string, redirectUri: string, code: string) {
  const res = await fetch(
    `${config.fbGraphBase}/${config.graphVersion}/oauth/access_token${qs({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code })}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  return (await parse(res)) as { access_token: string; token_type?: string; expires_in?: number };
}

/** Turn a short-lived Facebook user token into a 60-day one. System user tokens never expire and need no exchange. */
export async function exchangeFbLongLived(appId: string, appSecret: string, token: string) {
  const res = await fetch(
    `${config.fbGraphBase}/${config.graphVersion}/oauth/access_token${qs({ grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: token })}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  return (await parse(res)) as { access_token: string; token_type?: string; expires_in?: number };
}

/** Instagram professional accounts the Unified login token can act for. */
export async function listUnifiedInstagramAccounts(token: string): Promise<{ id: string; username?: string }[]> {
  const found = new Map<string, { id: string; username?: string }>();
  const collect = async (path: string, params: Params, pick: (row: any) => { id: string; username?: string } | null) => {
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await graphRequest('GET', path, token, { host: 'facebook', params: { ...params, limit: 100, after } });
      for (const row of r?.data ?? []) {
        const a = pick(row);
        if (a?.id && !found.has(a.id)) found.set(a.id, a);
      }
      after = r?.paging?.next ? r?.paging?.cursors?.after : undefined;
      if (!after) break;
    }
  };
  let firstError: unknown;
  try {
    await collect('me/assigned_instagram_accounts', { fields: 'id,username' }, (row) => ({ id: String(row.id), username: row.username }));
  } catch (err) {
    firstError = err;
  }
  if (!found.size) {
    try {
      await collect('me/accounts', { fields: 'instagram_business_account{id,username}' }, (row) =>
        row.instagram_business_account ? { id: String(row.instagram_business_account.id), username: row.instagram_business_account.username } : null,
      );
    } catch (err) {
      firstError ??= err;
    }
  }
  if (!found.size && firstError) throw firstError;
  return [...found.values()];
}

export async function grantedPermissions(token: string): Promise<string[]> {
  try {
    const r = await graphRequest('GET', 'me/permissions', token, { host: 'facebook' });
    return (r?.data ?? []).filter((p: any) => p.status === 'granted').map((p: any) => String(p.permission));
  } catch {
    return [];
  }
}
