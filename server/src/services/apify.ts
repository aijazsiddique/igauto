/**
 * Apify client, used only for what Meta's official API cannot do:
 *  - finding Instagram pages in a niche (search by keyword / hashtag)
 *  - reading posts of competitors that are personal accounts (Business Discovery only covers business/creator accounts)
 * The API token and limits are set by the owner in Settings and stored encrypted.
 */
import { sql } from '../db.js';
import { decrypt, encrypt } from '../crypto.js';
import { getSetting, setSetting } from '../settings.js';
import { HttpError } from '../util/errors.js';
import { logger } from '../logger.js';

export const APIFY_BASE = () => (process.env.APIFY_BASE_URL ?? 'https://api.apify.com').replace(/\/$/, '');

export interface ApifySettings {
  token: string | null;
  /** Actor used for search and post scraping (username~name or id) */
  actorId: string;
  /** Actor used for TikTok competitor pages (search, hashtags, profile posts) */
  tiktokActorId: string;
  /** Hard cap on the cost of a single Apify run, in USD */
  maxChargePerRunUsd: number;
  /** Stop starting Apify runs once this month's tracked spend reaches this, in USD (0 = no Apify runs) */
  monthlyBudgetUsd: number;
  /** Use Apify to find competitors in a niche */
  useForDiscovery: boolean;
  /** Use Apify to read posts of pages the official API cannot read (personal accounts) */
  useForScanFallback: boolean;
}

type Stored = Omit<ApifySettings, 'token'> & { tokenEnc?: string | null };

export const DEFAULT_ACTOR = 'apify~instagram-scraper';
export const DEFAULT_TIKTOK_ACTOR = 'clockworks~tiktok-scraper';

const DEFAULTS: Omit<ApifySettings, 'token'> = {
  actorId: DEFAULT_ACTOR,
  tiktokActorId: DEFAULT_TIKTOK_ACTOR,
  maxChargePerRunUsd: 0.5,
  monthlyBudgetUsd: 5,
  useForDiscovery: true,
  useForScanFallback: true,
};

export async function getApifySettings(): Promise<ApifySettings> {
  const raw = (await getSetting<Stored>('apify')) ?? ({} as Stored);
  let token: string | null = null;
  if (raw.tokenEnc) {
    try {
      token = decrypt(raw.tokenEnc);
    } catch {
      token = null;
    }
  }
  return {
    token,
    actorId: raw.actorId || DEFAULTS.actorId,
    tiktokActorId: raw.tiktokActorId || DEFAULTS.tiktokActorId,
    maxChargePerRunUsd: num(raw.maxChargePerRunUsd, DEFAULTS.maxChargePerRunUsd),
    monthlyBudgetUsd: num(raw.monthlyBudgetUsd, DEFAULTS.monthlyBudgetUsd),
    useForDiscovery: raw.useForDiscovery ?? DEFAULTS.useForDiscovery,
    useForScanFallback: raw.useForScanFallback ?? DEFAULTS.useForScanFallback,
  };
}

function num(v: unknown, d: number) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
}

/** Settings without the token, for the UI and MCP */
export async function publicApifySettings() {
  const s = await getApifySettings();
  const { token, ...rest } = s;
  return { ...rest, has_token: !!token, token_hint: token ? `…${token.slice(-4)}` : null, spent_this_month_usd: await spentThisMonth() };
}

export async function saveApifySettings(patch: Partial<ApifySettings> & { token?: string | null }) {
  const raw = (await getSetting<Stored>('apify')) ?? ({} as Stored);
  const next: Stored = { ...DEFAULTS, ...raw };
  if (patch.token !== undefined) next.tokenEnc = patch.token ? encrypt(patch.token) : null;
  if (patch.actorId !== undefined) {
    const a = String(patch.actorId).trim();
    if (!/^[A-Za-z0-9._-]+([~/][A-Za-z0-9._-]+)?$/.test(a)) throw new HttpError(400, 'Actor should look like apify~instagram-scraper or an actor id');
    next.actorId = a.replace('/', '~');
  }
  if (patch.tiktokActorId !== undefined) {
    const a = String(patch.tiktokActorId).trim();
    if (!/^[A-Za-z0-9._-]+([~/][A-Za-z0-9._-]+)?$/.test(a)) throw new HttpError(400, 'TikTok actor should look like clockworks~tiktok-scraper or an actor id');
    next.tiktokActorId = a.replace('/', '~');
  }
  if (patch.maxChargePerRunUsd !== undefined) next.maxChargePerRunUsd = clampMoney(patch.maxChargePerRunUsd, 'Max cost per run');
  if (patch.monthlyBudgetUsd !== undefined) next.monthlyBudgetUsd = clampMoney(patch.monthlyBudgetUsd, 'Monthly budget');
  if (patch.useForDiscovery !== undefined) next.useForDiscovery = !!patch.useForDiscovery;
  if (patch.useForScanFallback !== undefined) next.useForScanFallback = !!patch.useForScanFallback;
  await setSetting('apify', next);
  return publicApifySettings();
}

function clampMoney(v: unknown, label: string) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw new HttpError(400, `${label} must be between 0 and 1000 USD`);
  return Math.round(n * 100) / 100;
}

/** Apify spend tracked by igauto this calendar month (UTC) */
export async function spentThisMonth(): Promise<number> {
  const [r] = await sql<{ usd: string | null }[]>`
    SELECT coalesce(sum(apify_cost_usd), 0)::text AS usd FROM competitor_scans WHERE started_at >= date_trunc('month', now())`;
  return Number(r?.usd ?? 0);
}

export class ApifyUnavailable extends Error {}

/** Throws ApifyUnavailable with a readable reason when Apify can't be used now */
export async function requireApify(purpose: 'discovery' | 'scan', workspaceId: string): Promise<ApifySettings> {
  const [w] = await sql<{ allow_apify: boolean }[]>`SELECT allow_apify FROM workspaces WHERE id = ${workspaceId}`;
  if (!w?.allow_apify) throw new ApifyUnavailable('Apify is not turned on for this workspace (the owner can allow it in Settings > Workspaces)');
  const s = await getApifySettings();
  if (!s.token) throw new ApifyUnavailable('Apify is not set up (add your Apify API token in Settings)');
  if (purpose === 'discovery' && !s.useForDiscovery) throw new ApifyUnavailable('Apify discovery is turned off in Settings');
  if (purpose === 'scan' && !s.useForScanFallback) throw new ApifyUnavailable('Apify scanning of pages the official API can not read (personal Instagram pages and all TikTok pages) is turned off in Settings');
  const spent = await spentThisMonth();
  if (s.monthlyBudgetUsd <= 0 || spent + Math.min(s.maxChargePerRunUsd, s.monthlyBudgetUsd) > s.monthlyBudgetUsd + 1e-9) {
    throw new ApifyUnavailable(`Apify monthly budget reached ($${spent.toFixed(2)} of $${s.monthlyBudgetUsd.toFixed(2)} used)`);
  }
  return s;
}

async function apifyFetch(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${APIFY_BASE()}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    const msg = data?.error?.message ?? `HTTP ${res.status}`;
    const err: any = new Error(`Apify: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Check the token: returns the Apify username and plan */
export async function testToken(token?: string) {
  const t = token ?? (await getApifySettings()).token;
  if (!t) throw new HttpError(400, 'No Apify token saved');
  try {
    const me = await apifyFetch(t, 'GET', '/v2/users/me');
    return { ok: true, username: me?.data?.username ?? null, plan: me?.data?.plan?.id ?? null };
  } catch (err: any) {
    throw new HttpError(400, err.status === 401 ? 'Apify rejected this token' : err.message);
  }
}

export interface ApifyRunResult {
  items: any[];
  costUsd: number;
  runId: string;
  status: string;
}

const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);

/** Start an actor run with a cost cap, wait for it (up to timeoutSec) and return its dataset items and cost. */
export async function runActor(s: ApifySettings, input: Record<string, unknown>, opts: { maxItems: number; timeoutSec?: number }): Promise<ApifyRunResult> {
  const token = s.token!;
  const timeoutSec = opts.timeoutSec ?? 300;
  const q = new URLSearchParams({
    maxItems: String(Math.max(1, Math.floor(opts.maxItems))),
    maxTotalChargeUsd: String(s.maxChargePerRunUsd),
    timeout: String(timeoutSec),
    waitForFinish: '60',
  });
  let run = (await apifyFetch(token, 'POST', `/v2/acts/${encodeURIComponent(s.actorId)}/runs?${q}`, input)).data;
  const until = Date.now() + (timeoutSec + 60) * 1000;
  while (run && !TERMINAL.has(run.status) && Date.now() < until) {
    run = (await apifyFetch(token, 'GET', `/v2/actor-runs/${run.id}?waitForFinish=60`)).data;
  }
  if (!TERMINAL.has(run?.status)) {
    await apifyFetch(token, 'POST', `/v2/actor-runs/${run.id}/abort`).catch(() => {});
  }
  const costUsd = Number(run?.usageTotalUsd ?? 0) || 0;
  let items: any[] = [];
  if (run?.defaultDatasetId) {
    const d = await apifyFetch(token, 'GET', `/v2/datasets/${run.defaultDatasetId}/items?clean=true&format=json&limit=${Math.max(1, Math.floor(opts.maxItems))}`);
    items = Array.isArray(d) ? d : [];
  }
  if (run?.status !== 'SUCCEEDED') logger.warn({ runId: run?.id, status: run?.status, items: items.length }, 'apify run did not succeed');
  // Error items (e.g. private or missing profiles) are returned with an "error" key
  return { items, costUsd, runId: run?.id ?? '', status: run?.status ?? 'UNKNOWN' };
}

/** The same settings, running the TikTok actor */
export function forTikTok(s: ApifySettings): ApifySettings {
  return { ...s, actorId: s.tiktokActorId };
}
