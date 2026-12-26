import { config } from './config.js';

/**
 * Small client for Pinterest API v5 (official API, OAuth user tokens).
 * Accounts connected in "sandbox" mode talk to api-sandbox.pinterest.com: Pinterest makes Trial-access apps create
 * Pins there (they are visible only to the account owner) until the app is approved for Standard access.
 */

export type PinterestEnv = 'production' | 'sandbox';

export class PinterestError extends Error {
  status: number;
  code?: number;
  body: any;
  constructor(message: string, status: number, body: any) {
    super(message);
    this.status = status;
    this.body = body;
    this.code = typeof body?.code === 'number' ? body.code : undefined;
  }
  get isAuthError() {
    return this.status === 401 || this.code === 2 && /token/i.test(this.message);
  }
  get isRateLimit() {
    return this.status === 429 || this.code === 8;
  }
  /** "Apps with Trial access may not create Pins in production" */
  get isTrialWriteBlocked() {
    return this.code === 29 || /trial access/i.test(this.message);
  }
}

export function apiBase(env: PinterestEnv) {
  return env === 'sandbox' ? config.pinterestSandboxApiBase : config.pinterestApiBase;
}

type Params = Record<string, string | number | boolean | string[] | undefined | null>;

/** Arrays are sent as repeated parameters (OpenAPI "form" style), except where the caller joins them itself. */
export function query(params: Params): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      for (const x of v) if (x !== '' && x != null) u.append(k, String(x));
    } else u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}

const TIMEOUT_MS = 30_000;

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  if (!res.ok) {
    const msg = body?.message ?? body?.error_description ?? body?.error ?? `HTTP ${res.status}`;
    throw new PinterestError(String(msg), res.status, body);
  }
  return body;
}

async function send(url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err: any) {
    throw new PinterestError(err?.name === 'TimeoutError' ? 'Pinterest did not answer in time' : `Could not reach Pinterest: ${err?.message ?? err}`, 0, null);
  }
  return parse(res);
}

export interface PinterestTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  refresh_token_expires_at?: number;
  scope?: string;
  token_type?: string;
}

export const PINTEREST_SCOPES = [
  'user_accounts:read',
  'boards:read',
  'boards:write',
  'boards:read_secret',
  'boards:write_secret',
  'pins:read',
  'pins:write',
  'pins:read_secret',
  'pins:write_secret',
];

export function buildPinterestAuthorizeUrl(appId: string, redirectUri: string, state: string) {
  return `${config.pinterestOauthBase}/oauth/${query({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: PINTEREST_SCOPES.join(','),
    state,
  })}`;
}

function basic(appId: string, secret: string) {
  return 'Basic ' + Buffer.from(`${appId}:${secret}`).toString('base64');
}

async function tokenCall(env: PinterestEnv, appId: string, secret: string, form: Record<string, string>): Promise<PinterestTokenResponse> {
  return send(`${apiBase(env)}/v5/oauth/token`, {
    method: 'POST',
    headers: { Authorization: basic(appId, secret), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
}

export function exchangePinterestCode(env: PinterestEnv, appId: string, secret: string, code: string, redirectUri: string) {
  return tokenCall(env, appId, secret, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
}

export function refreshPinterestToken(env: PinterestEnv, appId: string, secret: string, refreshToken: string) {
  return tokenCall(env, appId, secret, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

export async function revokePinterestToken(env: PinterestEnv, appId: string, secret: string, token: string) {
  return send(`${apiBase(env)}/v5/oauth/token/revoke`, {
    method: 'POST',
    headers: { Authorization: basic(appId, secret), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, token_type_hint: 'access_token' }).toString(),
  });
}

export const TREND_REGIONS = [
  'US', 'CA', 'DE', 'FR', 'ES', 'IT', 'DE+AT+CH', 'GB+IE', 'IT+ES+PT+GR+MT', 'PL+RO+HU+SK+CZ', 'SE+DK+FI+NO', 'NL+BE+LU', 'AR', 'BR', 'CO', 'MX',
  'MX+AR+CO+CL', 'AU+NZ', 'MY', 'PH', 'TH', 'EG', 'CR+DO+EC+GT+PE', 'CY+CZ+GR+HU+MT+PL+RO+SK', 'TR', 'KR', 'AE+KW+QA+OM+BH+EG+IQ+DZ', 'IL+NG+PK+ZA+TR+MA',
] as const;
export const TREND_TYPES = ['growing', 'monthly', 'yearly', 'seasonal'] as const;
export const TREND_INTERESTS = [
  'animals', 'architecture', 'art', 'beauty', 'childrens_fashion', 'design', 'diy_and_crafts', 'education', 'electronics', 'entertainment',
  'event_planning', 'finance', 'food_and_drinks', 'gardening', 'health', 'home_decor', 'mens_fashion', 'parenting', 'quotes', 'sport', 'travel',
  'vehicles', 'wedding', 'womens_fashion',
] as const;
export const TREND_GENDERS = ['male', 'female', 'unknown'] as const;
export const TREND_AGES = ['18-24', '25-34', '35-44', '45-49', '50-54', '55-64', '65+'] as const;
export const FEATURED_REGIONS = ['US', 'GB+IE', 'CA'] as const;
export const FEATURED_INTERESTS = [
  'ALL', 'ANIMALS', 'ARCHITECTURE', 'ART', 'BEAUTY', 'DIY_AND_CRAFTS', 'EDUCATION', 'EVENT_PLANNING', 'FASHION', 'FOOD_AND_DRINKS', 'GARDENING',
  'HEALTH', 'HOME_DECOR', 'PARENTING', 'TRAVEL', 'WEDDING',
] as const;

export const PIN_METRICS = ['IMPRESSION', 'SAVE', 'PIN_CLICK', 'OUTBOUND_CLICK', 'TOTAL_COMMENTS', 'TOTAL_REACTIONS'];
export const ACCOUNT_METRICS = ['IMPRESSION', 'ENGAGEMENT', 'SAVE', 'PIN_CLICK', 'OUTBOUND_CLICK', 'ENGAGEMENT_RATE', 'SAVE_RATE', 'OUTBOUND_CLICK_RATE'];

export interface TrendQuery {
  region: string;
  trendType: string;
  interests?: string[];
  genders?: string[];
  ages?: string[];
  includeKeywords?: string[];
  limit?: number;
  includeDemographics?: boolean;
  normalizeAgainstGroup?: boolean;
}

export class PinterestClient {
  constructor(private token: string, public env: PinterestEnv = 'production') {}

  private url(path: string, params?: Params) {
    return `${apiBase(this.env)}/v5${path}${params ? query(params) : ''}`;
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: 'application/json', 'User-Agent': 'igauto/1.0' };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  get(path: string, params?: Params) {
    return send(this.url(path, params), { method: 'GET', headers: this.headers() });
  }

  post(path: string, body: unknown) {
    return send(this.url(path), { method: 'POST', headers: this.headers(true), body: JSON.stringify(body) });
  }

  del(path: string) {
    return send(this.url(path), { method: 'DELETE', headers: this.headers() });
  }

  me() {
    return this.get('/user_account');
  }

  listBoards(bookmark?: string) {
    return this.get('/boards', { page_size: 250, bookmark });
  }

  createBoard(b: { name: string; description?: string; privacy?: string }) {
    return this.post('/boards', b);
  }

  createPin(body: unknown) {
    return this.post('/pins', body);
  }

  getPin(id: string) {
    return this.get(`/pins/${encodeURIComponent(id)}`);
  }

  deletePin(id: string) {
    return this.del(`/pins/${encodeURIComponent(id)}`);
  }

  listPins(bookmark?: string, pageSize = 100) {
    return this.get('/pins', { page_size: pageSize, bookmark });
  }

  registerVideoUpload(): Promise<{ media_id: string; upload_url: string; upload_parameters: Record<string, string> }> {
    return this.post('/media', { media_type: 'video' });
  }

  mediaStatus(id: string): Promise<{ media_id: string; status: string }> {
    return this.get(`/media/${encodeURIComponent(id)}`);
  }

  trendingKeywords(t: TrendQuery) {
    return this.get(`/trends/keywords/${encodeURIComponent(t.region)}/top/${encodeURIComponent(t.trendType)}`, {
      interests: t.interests?.length ? t.interests : undefined,
      genders: t.genders?.length ? t.genders : undefined,
      ages: t.ages?.length ? t.ages : undefined,
      include_keywords: t.includeKeywords?.length ? t.includeKeywords : undefined,
      limit: t.limit,
      include_demographics: t.includeDemographics || undefined,
      normalize_against_group: t.normalizeAgainstGroup || undefined,
    });
  }

  featuredTopics(region: string, interest?: string) {
    return this.get('/trends/topics/featured', { region, interest });
  }

  userAnalytics(startDate: string, endDate: string, metrics = ACCOUNT_METRICS) {
    return this.get('/user_account/analytics', { start_date: startDate, end_date: endDate, metric_types: metrics.join(',') });
  }

  topPins(startDate: string, endDate: string, sortBy = 'IMPRESSION', num = 25) {
    return this.get('/user_account/analytics/top_pins', {
      start_date: startDate,
      end_date: endDate,
      sort_by: sortBy,
      num_of_pins: num,
      metric_types: ['IMPRESSION', 'SAVE', 'PIN_CLICK', 'OUTBOUND_CLICK', 'ENGAGEMENT'].join(','),
    });
  }

  pinsAnalytics(pinIds: string[], startDate: string, endDate: string, metrics = PIN_METRICS) {
    return this.get('/pins/analytics', { pin_ids: pinIds, start_date: startDate, end_date: endDate, metric_types: metrics.join(',') });
  }
}

/** Upload a video file to the upload URL Pinterest returned (an S3 form upload; no Pinterest token). */
export async function uploadVideoFile(uploadUrl: string, params: Record<string, string>, data: Buffer, mime: string, filename: string) {
  const form = new FormData();
  for (const [k, v] of Object.entries(params ?? {})) form.append(k, String(v));
  form.append('file', new Blob([new Uint8Array(data)], { type: mime }), filename);
  let res: Response;
  try {
    res = await fetch(uploadUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(10 * 60_000) });
  } catch (err: any) {
    throw new PinterestError(`Video upload failed: ${err?.message ?? err}`, 0, null);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new PinterestError(`Video upload failed (HTTP ${res.status}) ${text.slice(0, 200)}`.trim(), res.status, null);
  }
}

/** Plain-language explanation for a Pinterest error, with what to do next. */
export function explainPinterestError(err: unknown, env?: PinterestEnv): string {
  if (!(err instanceof PinterestError)) return String((err as any)?.message ?? err);
  if (err.isTrialWriteBlocked) {
    return env === 'sandbox'
      ? `Pinterest refused: ${err.message}`
      : 'Your Pinterest app has Trial access, so Pinterest does not let it create Pins or boards on your live account yet. Connect the account in sandbox mode to test (those Pins are visible only to you), or get Standard access for the app (see Settings > Pinterest app).';
  }
  if (err.isAuthError) return 'Pinterest did not accept the login for this account any more. Connect it again on the Pinterest page.';
  if (err.isRateLimit) return 'Pinterest rate limit reached for now. Trial-access apps get about 1,000 calls a day; try again later.';
  if (err.status === 403) return `Pinterest refused this (${err.message}). The app may not have access to this feature yet.`;
  return `Pinterest: ${err.message}`;
}
