import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { inWs, requireWs } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import { nextScanTime } from './competitors.js';
import {
  FEATURED_INTERESTS,
  FEATURED_REGIONS,
  PinterestError,
  TREND_AGES,
  TREND_GENDERS,
  TREND_INTERESTS,
  TREND_REGIONS,
  TREND_TYPES,
  explainPinterestError,
} from '../pinterestApi.js';
import { PinterestAccountRow, getPinterestAccount, isValidTz, resolvePinterestAccount, withPinterest } from './pinterest.js';

/**
 * Pinterest Trends: live research (Pinterest's "List trending keywords" API, today's data only) and trackers that save
 * the same query every day, so rising keywords can be followed over time.
 */

export interface TrendKeyword {
  keyword: string;
  rank: number;
  pct_growth_wow: number | null;
  pct_growth_mom: number | null;
  pct_growth_yoy: number | null;
  time_series: { date: string; value: number }[];
  demographics: any | null;
}

function num(v: any): number | null {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : Math.round(n);
}

/** Pinterest returns weekly values as an object { "YYYY-MM-DD": value }; arrays of {date,value} are accepted too. */
export function normalizeSeries(ts: any): { date: string; value: number }[] {
  if (!ts) return [];
  let pairs: [string, number][] = [];
  if (Array.isArray(ts)) pairs = ts.map((x: any) => [String(x?.date ?? ''), Number(x?.value ?? x?.count ?? NaN)]);
  else if (typeof ts === 'object') pairs = Object.entries(ts).map(([k, v]) => [k, Number(v)]);
  return pairs
    .filter(([d, v]) => /^\d{4}-\d{2}-\d{2}/.test(d) && Number.isFinite(v))
    .map(([d, v]) => ({ date: d.slice(0, 10), value: v }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function normalizeTrends(resp: any): TrendKeyword[] {
  const list = Array.isArray(resp?.trends) ? resp.trends : Array.isArray(resp) ? resp : [];
  return list
    .filter((t: any) => t && String(t.keyword ?? '').trim())
    .map((t: any, i: number) => ({
      keyword: String(t.keyword).trim(),
      rank: i + 1,
      pct_growth_wow: num(t.pct_growth_wow),
      pct_growth_mom: num(t.pct_growth_mom),
      pct_growth_yoy: num(t.pct_growth_yoy),
      time_series: normalizeSeries(t.time_series),
      demographics: t.demographics ?? null,
    }));
}

export const trendQuerySchema = z.object({
  account_id: z.string().uuid().nullable().optional(),
  region: z.enum(TREND_REGIONS).default('US'),
  trend_type: z.enum(TREND_TYPES).default('growing'),
  interests: z.array(z.enum(TREND_INTERESTS)).max(24).default([]),
  genders: z.array(z.enum(TREND_GENDERS)).max(3).default([]),
  ages: z.array(z.enum(TREND_AGES)).max(7).default([]),
  include_keywords: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  limit: z.number().int().min(1).max(50).default(50),
  include_demographics: z.boolean().default(false),
  normalize_against_group: z.boolean().default(false),
});
export type TrendQueryInput = z.infer<typeof trendQuerySchema>;

const cache = new Map<string, { at: number; data: TrendKeyword[] }>();
const CACHE_MS = 30 * 60_000;

async function fetchTrends(a: PinterestAccountRow, q: TrendQueryInput, useCache: boolean): Promise<TrendKeyword[]> {
  const key = JSON.stringify([a.env, q.region, q.trend_type, [...q.interests].sort(), [...q.genders].sort(), [...q.ages].sort(), q.include_keywords, q.limit, q.include_demographics, q.normalize_against_group]);
  const hit = cache.get(key);
  if (useCache && hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const resp = await withPinterest(a, (c) =>
    c.trendingKeywords({
      region: q.region,
      trendType: q.trend_type,
      interests: q.interests,
      genders: q.genders,
      ages: q.ages,
      includeKeywords: q.include_keywords,
      limit: q.limit,
      includeDemographics: q.include_demographics,
      normalizeAgainstGroup: q.normalize_against_group,
    }),
  );
  const data = normalizeTrends(resp);
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return data;
}

export function clearTrendCache() {
  cache.clear();
}

/** Live research. Uses up one Pinterest API call (results are cached for 30 minutes). */
export async function researchTrends(raw: unknown) {
  const p = trendQuerySchema.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid trend search', p.error.issues.slice(0, 10));
  const q = p.data;
  const a = await resolvePinterestAccount(q.account_id ?? null);
  try {
    const keywords = await fetchTrends(a, q, true);
    return { region: q.region, trend_type: q.trend_type, account: { id: a.id, username: a.username, env: a.env }, date: new Date().toISOString().slice(0, 10), keywords };
  } catch (err) {
    throw new HttpError(err instanceof PinterestError && err.isRateLimit ? 429 : 400, trendErrorText(err, a));
  }
}

function trendErrorText(err: unknown, a: PinterestAccountRow) {
  if (err instanceof PinterestError && (err.status === 403 || err.status === 401) && !err.isAuthError) {
    return `Pinterest refused the trends request (${err.message}). The Trends API may need Standard access or a business account for this app.`;
  }
  return explainPinterestError(err, a.env);
}

export async function featuredTopics(raw: unknown) {
  const p = z.object({ account_id: z.string().uuid().nullable().optional(), region: z.enum(FEATURED_REGIONS).default('US'), interest: z.enum(FEATURED_INTERESTS).default('ALL') }).parse(raw ?? {});
  const a = await resolvePinterestAccount(p.account_id ?? null);
  let resp: any;
  try {
    resp = await withPinterest(a, (c) => c.featuredTopics(p.region, p.interest));
  } catch (err) {
    throw new HttpError(400, trendErrorText(err, a));
  }
  const groups = Array.isArray(resp) ? resp : Array.isArray(resp?.items) ? resp.items : [];
  return groups.map((g: any) => ({
    interest: g.interest ?? null,
    market: g.market ?? p.region,
    topics: (g.trends ?? []).map((t: any) => ({
      id: String(t.id ?? ''),
      title: String(t.title ?? ''),
      description: String(t.description ?? ''),
      percent_growth_mom: num(t.percent_growth_mom),
      related_searches: Array.isArray(t.related_searches) ? t.related_searches.map(String) : [],
      related_interests: Array.isArray(t.related_interests) ? t.related_interests.map(String) : [],
      time_series: normalizeSeries(t.time_series),
      images: (t.pins ?? []).map((x: any) => x?.src).filter(Boolean).slice(0, 6),
    })),
  }));
}

// ---------------------------------------------------------------- trackers

const trackerInput = z.object({
  name: z.string().trim().min(1).max(120),
  account_id: z.string().uuid().nullable().optional(),
  region: z.enum(TREND_REGIONS).default('US'),
  trend_type: z.enum(TREND_TYPES).default('growing'),
  interests: z.array(z.enum(TREND_INTERESTS)).max(24).default([]),
  genders: z.array(z.enum(TREND_GENDERS)).max(3).default([]),
  ages: z.array(z.enum(TREND_AGES)).max(7).default([]),
  include_keywords: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  max_results: z.number().int().min(1).max(50).default(50),
  active: z.boolean().default(true),
  capture_hour: z.number().int().min(0).max(23).default(6),
  timezone: z.string().max(60).default('UTC'),
});

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function nextRun(hour: number, tz: string, from = new Date()) {
  return nextScanTime(ALL_DAYS, hour, tz, from);
}

export async function listTrackers() {
  return sql`
    SELECT t.*, a.username AS account_username, a.env AS account_env,
      (SELECT max(captured_on) FROM pinterest_trend_snapshots s WHERE s.tracker_id = t.id) AS last_captured_on,
      (SELECT count(DISTINCT captured_on)::int FROM pinterest_trend_snapshots s WHERE s.tracker_id = t.id) AS days_captured
    FROM pinterest_trend_trackers t LEFT JOIN pinterest_accounts a ON a.id = t.account_id
    WHERE ${inWs('t.workspace_id')} ORDER BY t.created_at`;
}

export async function getTracker(id: string) {
  const [r] = await sql`SELECT * FROM pinterest_trend_trackers WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'Trend tracker not found');
  return r;
}

export async function resolveTracker(ref: string) {
  const s = ref.trim();
  const [r] = await sql`SELECT * FROM pinterest_trend_trackers WHERE (id::text = ${s} OR lower(name) = lower(${s})) AND ${inWs('workspace_id')} LIMIT 1`;
  if (!r) throw new HttpError(404, `Trend tracker "${ref}" not found`);
  return r;
}

export async function createTracker(raw: unknown, opts: { runNow?: boolean } = {}) {
  const p = trackerInput.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid tracker', p.error.issues.slice(0, 10));
  const i = p.data;
  if (!isValidTz(i.timezone)) throw new HttpError(400, 'Unknown time zone');
  const ws = requireWs();
  const account = i.account_id ? await getPinterestAccount(i.account_id) : await resolvePinterestAccount(null);
  const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pinterest_trend_trackers WHERE workspace_id = ${ws}`;
  if (n!.n >= 25) throw new HttpError(400, 'A workspace can have up to 25 trend trackers');
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO pinterest_trend_trackers (workspace_id, account_id, name, region, trend_type, interests, genders, ages, include_keywords,
      max_results, active, capture_hour, timezone, next_run_at)
    VALUES (${ws}, ${account.id}, ${i.name}, ${i.region}, ${i.trend_type}, ${i.interests}, ${i.genders}, ${i.ages}, ${i.include_keywords},
      ${i.max_results}, ${i.active}, ${i.capture_hour}, ${i.timezone}, ${i.active ? nextRun(i.capture_hour, i.timezone) : null})
    RETURNING id`;
  if (opts.runNow !== false && i.active) await enqueue('pinterest.trends.capture', { trackerId: row!.id }, { maxAttempts: 2, dedupeKey: `trends:${row!.id}` });
  return getTracker(row!.id);
}

export async function updateTracker(id: string, raw: unknown) {
  const cur: any = await getTracker(id);
  const p = trackerInput.partial().safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid tracker', p.error.issues.slice(0, 10));
  const i = { ...cur, ...Object.fromEntries(Object.entries(p.data).filter(([, v]) => v !== undefined)) };
  if (!isValidTz(i.timezone)) throw new HttpError(400, 'Unknown time zone');
  if (p.data.account_id) await getPinterestAccount(p.data.account_id);
  await sql`
    UPDATE pinterest_trend_trackers SET name = ${i.name}, account_id = ${i.account_id}, region = ${i.region}, trend_type = ${i.trend_type},
      interests = ${i.interests}, genders = ${i.genders}, ages = ${i.ages}, include_keywords = ${i.include_keywords}, max_results = ${i.max_results},
      active = ${i.active}, capture_hour = ${i.capture_hour}, timezone = ${i.timezone},
      next_run_at = ${i.active ? nextRun(i.capture_hour, i.timezone) : null}, updated_at = now()
    WHERE id = ${id}`;
  return getTracker(id);
}

export async function deleteTracker(id: string) {
  await getTracker(id);
  await sql`DELETE FROM pinterest_trend_trackers WHERE id = ${id}`;
  return { ok: true };
}

export async function captureNow(id: string) {
  await getTracker(id);
  await enqueue('pinterest.trends.capture', { trackerId: id, manual: true }, { maxAttempts: 1, dedupeKey: `trends:${id}` });
  return { queued: true };
}

function localDate(d: Date, tz: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** Capture today's trending keywords for one tracker (re-running the same day replaces that day's list). */
export async function runTracker(trackerId: string, now = new Date()) {
  const [t] = await sql`SELECT * FROM pinterest_trend_trackers WHERE id = ${trackerId}`;
  if (!t) return null;
  const [a] = t.account_id
    ? await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE id = ${t.account_id}`
    : await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE workspace_id = ${t.workspace_id} ORDER BY (status = 'active') DESC, (env = 'production') DESC, created_at LIMIT 1`;
  if (!a) {
    await sql`UPDATE pinterest_trend_trackers SET last_status = 'failed', last_error = 'No Pinterest account connected', last_run_at = now() WHERE id = ${t.id}`;
    return null;
  }
  const day = localDate(now, t.timezone);
  try {
    const keywords = await fetchTrends(
      a,
      {
        account_id: a.id,
        region: t.region,
        trend_type: t.trend_type,
        interests: t.interests,
        genders: t.genders,
        ages: t.ages,
        include_keywords: t.include_keywords,
        limit: t.max_results,
        include_demographics: true,
        normalize_against_group: false,
      } as TrendQueryInput,
      false,
    );
    await sql.begin(async (tx) => {
      await tx`DELETE FROM pinterest_trend_snapshots WHERE tracker_id = ${t.id} AND captured_on = ${day}`;
      for (const k of keywords) {
        await tx`
          INSERT INTO pinterest_trend_snapshots (tracker_id, captured_on, keyword, rank, pct_growth_wow, pct_growth_mom, pct_growth_yoy, time_series, demographics)
          VALUES (${t.id}, ${day}, ${k.keyword.toLowerCase()}, ${k.rank}, ${k.pct_growth_wow}, ${k.pct_growth_mom}, ${k.pct_growth_yoy},
            ${k.time_series.length ? tx.json(k.time_series as any) : null}, ${k.demographics ? tx.json(k.demographics) : null})
          ON CONFLICT (tracker_id, captured_on, keyword) DO NOTHING`;
      }
    });
    await sql`UPDATE pinterest_trend_trackers SET last_status = 'ok', last_error = NULL, last_run_at = now(), account_id = ${a.id} WHERE id = ${t.id}`;
    await emit({ type: 'pinterest.trends_captured', workspaceId: t.workspace_id, data: { tracker_id: t.id, name: t.name, date: day, keywords: keywords.length } });
    return { date: day, keywords: keywords.length };
  } catch (err) {
    const msg = trendErrorText(err, a).slice(0, 500);
    await sql`UPDATE pinterest_trend_trackers SET last_status = 'failed', last_error = ${msg}, last_run_at = now() WHERE id = ${t.id}`;
    logger.warn({ trackerId: t.id, err: msg }, 'trend capture failed');
    return null;
  }
}

registerJob('pinterest.trends.capture', async ({ trackerId }) => {
  await runTracker(trackerId);
});

/** Every hour: capture trackers that are due and move their next time forward */
export async function trendsTick(now = new Date()) {
  const due = await sql`SELECT * FROM pinterest_trend_trackers WHERE active AND next_run_at IS NOT NULL AND next_run_at <= ${now}`;
  for (const t of due) {
    await sql`UPDATE pinterest_trend_trackers SET next_run_at = ${nextRun(t.capture_hour, t.timezone, now)} WHERE id = ${t.id}`;
    await enqueue('pinterest.trends.capture', { trackerId: t.id }, { maxAttempts: 2, dedupeKey: `trends:${t.id}` });
  }
  const missing = await sql`SELECT * FROM pinterest_trend_trackers WHERE active AND next_run_at IS NULL`;
  for (const t of missing) await sql`UPDATE pinterest_trend_trackers SET next_run_at = ${nextRun(t.capture_hour, t.timezone, now)} WHERE id = ${t.id}`;
  return due.length;
}

registerJob('pinterest.trends.tick', async () => {
  try {
    await trendsTick();
  } finally {
    await enqueue('pinterest.trends.tick', {}, { delayMs: 30 * 60_000, dedupeKey: 'pinterest.trends.tick' });
  }
});

function iso(d: any): string {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

/**
 * Keywords of a tracker's latest capture with how they moved: rank change since the previous capture,
 * when each was first seen, how many days it has been in the list, and its rank history.
 */
export async function trackerKeywords(trackerId: string, opts: { days?: number; filter?: 'all' | 'new' | 'rising' | 'climbing' } = {}) {
  const t: any = await getTracker(trackerId);
  const days = Math.min(Math.max(opts.days ?? 30, 2), 365);
  const dates = await sql<{ d: string }[]>`
    SELECT DISTINCT captured_on::text AS d FROM pinterest_trend_snapshots WHERE tracker_id = ${t.id} ORDER BY d DESC LIMIT ${days}`;
  if (!dates.length) return { tracker: t, latest: null, previous: null, captures: 0, keywords: [], dropped: [] };
  const latest = dates[0]!.d;
  const previous = dates[1]?.d ?? null;
  const oldest = dates[dates.length - 1]!.d;
  const rows = await sql`
    SELECT keyword, captured_on::text AS d, rank, pct_growth_wow, pct_growth_mom, pct_growth_yoy, time_series, demographics
    FROM pinterest_trend_snapshots WHERE tracker_id = ${t.id} AND captured_on >= ${oldest} ORDER BY captured_on`;
  const first = await sql<{ keyword: string; first_seen: string }[]>`
    SELECT keyword, min(captured_on)::text AS first_seen FROM pinterest_trend_snapshots WHERE tracker_id = ${t.id} GROUP BY keyword`;
  const firstSeen = new Map(first.map((r) => [r.keyword, r.first_seen]));
  const byKw = new Map<string, any[]>();
  for (const r of rows) {
    const list = byKw.get(r.keyword) ?? [];
    list.push(r);
    byKw.set(r.keyword, list);
  }
  const out: any[] = [];
  for (const [kw, list] of byKw) {
    const cur = list.find((x) => x.d === latest);
    if (!cur) continue;
    const prev = previous ? list.find((x) => x.d === previous) : undefined;
    const fs = firstSeen.get(kw) ?? latest;
    const isNew = !!previous && fs === latest;
    out.push({
      keyword: kw,
      rank: cur.rank,
      previous_rank: prev?.rank ?? null,
      rank_change: prev ? prev.rank - cur.rank : null,
      movement: isNew ? 'new' : !prev ? 'back' : prev.rank > cur.rank ? 'up' : prev.rank < cur.rank ? 'down' : 'same',
      first_seen: fs,
      days_in_list: list.length,
      pct_growth_wow: cur.pct_growth_wow,
      pct_growth_mom: cur.pct_growth_mom,
      pct_growth_yoy: cur.pct_growth_yoy,
      time_series: cur.time_series ?? [],
      demographics: cur.demographics ?? null,
      rank_history: list.map((x) => ({ date: x.d, rank: x.rank })),
    });
  }
  if (!previous) for (const k of out) k.movement = 'first_capture';
  out.sort((a, b) => a.rank - b.rank);
  const prevOnly = previous ? rows.filter((r: any) => r.d === previous && !out.some((k) => k.keyword === r.keyword)).map((r: any) => ({ keyword: r.keyword, last_rank: r.rank })) : [];
  let keywords = out;
  if (opts.filter === 'new') keywords = out.filter((k) => k.movement === 'new');
  else if (opts.filter === 'climbing') keywords = out.filter((k) => (k.rank_change ?? 0) > 0).sort((a, b) => b.rank_change - a.rank_change);
  else if (opts.filter === 'rising') keywords = [...out].filter((k) => (k.pct_growth_wow ?? 0) > 0).sort((a, b) => (b.pct_growth_wow ?? 0) - (a.pct_growth_wow ?? 0));
  return { tracker: t, latest, previous, captures: dates.length, keywords, dropped: prevOnly };
}

/** Rank history of one keyword in a tracker (for a chart) */
export async function keywordHistory(trackerId: string, keyword: string) {
  await getTracker(trackerId);
  return sql`SELECT captured_on::text AS date, rank, pct_growth_wow, pct_growth_mom, pct_growth_yoy
    FROM pinterest_trend_snapshots WHERE tracker_id = ${trackerId} AND keyword = ${keyword.toLowerCase()} ORDER BY captured_on`;
}

/** Latest numbers we have for a keyword in any tracker of the workspace (for the AI Pin writer). */
export async function latestKeywordStats(workspaceId: string, keyword: string) {
  const [r] = await sql`
    SELECT s.keyword, s.rank, s.pct_growth_wow, s.pct_growth_mom, s.pct_growth_yoy, s.captured_on::text AS date, t.region, t.trend_type, s.time_series
    FROM pinterest_trend_snapshots s JOIN pinterest_trend_trackers t ON t.id = s.tracker_id
    WHERE t.workspace_id = ${workspaceId} AND s.keyword = ${keyword.trim().toLowerCase()}
    ORDER BY s.captured_on DESC, s.rank LIMIT 1`;
  return r ?? null;
}

export const TREND_OPTIONS = {
  regions: TREND_REGIONS,
  trend_types: TREND_TYPES,
  interests: TREND_INTERESTS,
  genders: TREND_GENDERS,
  ages: TREND_AGES,
  featured_regions: FEATURED_REGIONS,
  featured_interests: FEATURED_INTERESTS,
};

export { iso };
