import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { inWs } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { PinterestError, explainPinterestError } from '../pinterestApi.js';
import { PinterestAccountRow, getPinterestAccount, withPinterest } from './pinterest.js';

/**
 * Pinterest analytics: account totals per day (kept in igauto beyond Pinterest's 90-day window) and per-Pin totals for the
 * last 30 days. Pinterest has no board analytics endpoint, so board numbers are the sum of their Pins.
 * Sandbox accounts have no organic analytics on Pinterest's side.
 */

function day(d: Date) {
  return d.toISOString().slice(0, 10);
}

/** Pinterest answers { "all": { daily_metrics, summary_metrics } } (or the object itself) */
function firstBlock(resp: any): any {
  if (!resp || typeof resp !== 'object') return null;
  if (resp.daily_metrics || resp.summary_metrics) return resp;
  for (const v of Object.values(resp)) if (v && typeof v === 'object' && ((v as any).daily_metrics || (v as any).summary_metrics)) return v;
  return null;
}

const n = (v: any) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? 0 : Math.round(Number(v)));

export async function syncAccountMetrics(a: PinterestAccountRow, days = 90) {
  const end = new Date();
  const start = new Date(Date.now() - (days - 1) * 86400_000);
  const resp = await withPinterest(a, (c) => c.userAnalytics(day(start), day(end)));
  const block = firstBlock(resp);
  let count = 0;
  for (const d of block?.daily_metrics ?? []) {
    if (!d?.date) continue;
    const m = d.metrics ?? {};
    await sql`
      INSERT INTO pinterest_daily_metrics (account_id, date, impressions, engagements, saves, pin_clicks, outbound_clicks, data_status)
      VALUES (${a.id}, ${String(d.date).slice(0, 10)}, ${n(m.IMPRESSION)}, ${n(m.ENGAGEMENT)}, ${n(m.SAVE)}, ${n(m.PIN_CLICK)}, ${n(m.OUTBOUND_CLICK)}, ${d.data_status ?? null})
      ON CONFLICT (account_id, date) DO UPDATE SET impressions = EXCLUDED.impressions, engagements = EXCLUDED.engagements, saves = EXCLUDED.saves,
        pin_clicks = EXCLUDED.pin_clicks, outbound_clicks = EXCLUDED.outbound_clicks, data_status = EXCLUDED.data_status`;
    count++;
  }
  return count;
}

/** Per-Pin totals: the account's newest Pins (up to maxPins) and their last-30-day numbers. */
export async function syncPinStats(a: PinterestAccountRow, opts: { maxPins?: number; days?: number } = {}) {
  const maxPins = opts.maxPins ?? 500;
  const days = opts.days ?? 30;
  const pins: any[] = [];
  let bookmark: string | undefined;
  while (pins.length < maxPins) {
    const r = await withPinterest(a, (c) => c.listPins(bookmark, 100));
    pins.push(...(r.items ?? []));
    bookmark = r.bookmark || undefined;
    if (!bookmark) break;
  }
  const end = new Date();
  const start = new Date(Date.now() - (days - 1) * 86400_000);
  for (let i = 0; i < pins.length; i += 100) {
    const batch = pins.slice(i, i + 100);
    let stats: any = {};
    try {
      stats = await withPinterest(a, (c) => c.pinsAnalytics(batch.map((p) => String(p.id)), day(start), day(end)));
    } catch (err) {
      if (err instanceof PinterestError && (err.isRateLimit || err.isAuthError)) throw err;
      logger.warn({ err: (err as Error).message }, 'pin analytics batch failed');
    }
    for (const p of batch) {
      const id = String(p.id);
      const block = firstBlock(stats?.[id]);
      const s = block?.summary_metrics ?? {};
      const life = block?.lifetime_metrics ?? {};
      const image = p.media?.images?.['400x300']?.url ?? p.media?.images?.['600x']?.url ?? p.media?.cover_image_url ?? p.media?.images?.['150x150']?.url ?? null;
      await sql`
        INSERT INTO pinterest_pin_stats (account_id, pin_id, board_id, title, description, image_url, link, pin_created_at, impressions, saves,
          pin_clicks, outbound_clicks, comments, reactions, period_days, synced_at)
        VALUES (${a.id}, ${id}, ${p.board_id ? String(p.board_id) : null}, ${p.title ?? null}, ${p.description ? String(p.description).slice(0, 800) : null},
          ${image}, ${p.link ?? null}, ${p.created_at ? new Date(p.created_at) : null}, ${n(s.IMPRESSION)}, ${n(s.SAVE)}, ${n(s.PIN_CLICK)},
          ${n(s.OUTBOUND_CLICK)}, ${n(s.TOTAL_COMMENTS ?? life.TOTAL_COMMENTS)}, ${n(s.TOTAL_REACTIONS ?? life.TOTAL_REACTIONS)}, ${days}, now())
        ON CONFLICT (account_id, pin_id) DO UPDATE SET board_id = EXCLUDED.board_id, title = EXCLUDED.title, description = EXCLUDED.description,
          image_url = EXCLUDED.image_url, link = EXCLUDED.link, pin_created_at = EXCLUDED.pin_created_at, impressions = EXCLUDED.impressions,
          saves = EXCLUDED.saves, pin_clicks = EXCLUDED.pin_clicks, outbound_clicks = EXCLUDED.outbound_clicks, comments = EXCLUDED.comments,
          reactions = EXCLUDED.reactions, period_days = EXCLUDED.period_days, synced_at = now()`;
    }
  }
  if (!bookmark) {
    const ids = pins.map((p) => String(p.id));
    await sql`DELETE FROM pinterest_pin_stats WHERE account_id = ${a.id} AND NOT (pin_id = ANY(${ids}))`;
  }
  return pins.length;
}

const NUM_KEYS = ['impressions', 'engagements', 'saves', 'pin_clicks', 'outbound_clicks', 'comments', 'reactions'];
/** bigint columns come back as strings from Postgres: give numbers to the app and agents */
export function numify<T extends Record<string, any>>(rows: T[]): T[] {
  for (const r of rows) for (const k of NUM_KEYS) if (r[k] !== undefined && r[k] !== null) (r as any)[k] = Number(r[k]);
  return rows;
}

const lastRun = new Map<string, number>();

/** Refresh one account's analytics now (at most every 10 minutes per account, to spare Trial-access quota). */
export async function refreshAnalytics(accountId: string, opts: { force?: boolean } = {}) {
  const a = await getPinterestAccount(accountId);
  if (a.env === 'sandbox') throw new HttpError(400, "Pinterest's sandbox has no Pin or account analytics. Connect the production account to see numbers.");
  const last = lastRun.get(a.id) ?? 0;
  if (!opts.force && Date.now() - last < 10 * 60_000) throw new HttpError(429, 'Analytics were refreshed less than 10 minutes ago');
  lastRun.set(a.id, Date.now());
  try {
    const daysSaved = await syncAccountMetrics(a);
    const pins = await syncPinStats(a);
    await sql`UPDATE pinterest_accounts SET last_synced_at = now() WHERE id = ${a.id}`;
    return { days: daysSaved, pins };
  } catch (err) {
    throw new HttpError(err instanceof PinterestError && err.isRateLimit ? 429 : 400, explainPinterestError(err, a.env));
  }
}

registerJob('pinterest.analytics.sync', async ({ accountId }) => {
  const [a] = await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE id = ${accountId}`;
  if (!a || a.env === 'sandbox' || a.status !== 'active') return;
  await syncAccountMetrics(a);
  await syncPinStats(a);
  lastRun.set(a.id, Date.now());
});

/** Once a day per production account */
registerJob('pinterest.analytics.tick', async () => {
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT a.id FROM pinterest_accounts a WHERE a.env = 'production' AND a.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM pinterest_pin_stats s WHERE s.account_id = a.id AND s.synced_at > now() - interval '20 hours')`;
    for (const r of rows) await enqueue('pinterest.analytics.sync', { accountId: r.id }, { maxAttempts: 2, dedupeKey: `pinterest.analytics:${r.id}` });
  } finally {
    await enqueue('pinterest.analytics.tick', {}, { delayMs: 3 * 3600_000, dedupeKey: 'pinterest.analytics.tick' });
  }
});

/** Numbers for the analytics screen and the MCP tool: totals, daily series, top Pins, boards, Pins published from igauto. */
export async function getAnalytics(opts: { accountId?: string; days?: number } = {}) {
  const days = Math.min(Math.max(opts.days ?? 30, 1), 365);
  const accounts = opts.accountId
    ? [await getPinterestAccount(opts.accountId)]
    : await sql<PinterestAccountRow[]>`SELECT * FROM pinterest_accounts WHERE ${inWs('workspace_id')} AND env = 'production' ORDER BY created_at`;
  const ids = accounts.map((a) => a.id);
  const since = day(new Date(Date.now() - (days - 1) * 86400_000));
  const prevSince = day(new Date(Date.now() - (2 * days - 1) * 86400_000));
  const daily = await sql`
    SELECT date::text AS date, sum(impressions)::bigint AS impressions, sum(engagements)::bigint AS engagements, sum(saves)::bigint AS saves,
      sum(pin_clicks)::bigint AS pin_clicks, sum(outbound_clicks)::bigint AS outbound_clicks
    FROM pinterest_daily_metrics WHERE account_id = ANY(${ids}::uuid[]) AND date >= ${since} GROUP BY date ORDER BY date`;
  const [tot] = await sql`
    SELECT coalesce(sum(impressions),0)::bigint AS impressions, coalesce(sum(engagements),0)::bigint AS engagements, coalesce(sum(saves),0)::bigint AS saves,
      coalesce(sum(pin_clicks),0)::bigint AS pin_clicks, coalesce(sum(outbound_clicks),0)::bigint AS outbound_clicks
    FROM pinterest_daily_metrics WHERE account_id = ANY(${ids}::uuid[]) AND date >= ${since}`;
  const [prev] = await sql`
    SELECT coalesce(sum(impressions),0)::bigint AS impressions, coalesce(sum(saves),0)::bigint AS saves, coalesce(sum(outbound_clicks),0)::bigint AS outbound_clicks
    FROM pinterest_daily_metrics WHERE account_id = ANY(${ids}::uuid[]) AND date >= ${prevSince} AND date < ${since}`;
  const topPins = await sql`
    SELECT s.*, b.name AS board_name, a.username AS account_username
    FROM pinterest_pin_stats s JOIN pinterest_accounts a ON a.id = s.account_id
    LEFT JOIN pinterest_boards b ON b.account_id = s.account_id AND b.board_id = s.board_id
    WHERE s.account_id = ANY(${ids}::uuid[]) ORDER BY s.impressions DESC, s.saves DESC LIMIT 25`;
  const boards = await sql`
    SELECT b.board_id, b.name, b.pin_count, b.follower_count, b.image_url, a.username AS account_username,
      coalesce(sum(s.impressions),0)::bigint AS impressions, coalesce(sum(s.saves),0)::bigint AS saves,
      coalesce(sum(s.pin_clicks),0)::bigint AS pin_clicks, coalesce(sum(s.outbound_clicks),0)::bigint AS outbound_clicks,
      count(s.pin_id)::int AS pins_with_stats
    FROM pinterest_boards b JOIN pinterest_accounts a ON a.id = b.account_id
    LEFT JOIN pinterest_pin_stats s ON s.account_id = b.account_id AND s.board_id = b.board_id
    WHERE b.account_id = ANY(${ids}::uuid[]) GROUP BY b.board_id, b.name, b.pin_count, b.follower_count, b.image_url, a.username
    ORDER BY impressions DESC, b.name LIMIT 100`;
  const fromIgauto = await sql`
    SELECT p.id, p.title, p.board_name, p.pin_url, p.published_at, p.keywords, p.media_urls,
      coalesce(s.impressions,0)::bigint AS impressions, coalesce(s.saves,0)::bigint AS saves, coalesce(s.pin_clicks,0)::bigint AS pin_clicks,
      coalesce(s.outbound_clicks,0)::bigint AS outbound_clicks
    FROM pinterest_pins p LEFT JOIN pinterest_pin_stats s ON s.account_id = p.account_id AND s.pin_id = p.pinterest_pin_id
    WHERE p.account_id = ANY(${ids}::uuid[]) AND p.status = 'published' ORDER BY p.published_at DESC LIMIT 50`;
  const [sync] = await sql<{ at: Date | null }[]>`SELECT max(synced_at) AS at FROM pinterest_pin_stats WHERE account_id = ANY(${ids}::uuid[])`;
  const rate = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10000) / 100 : null);
  const t = { impressions: Number(tot!.impressions), engagements: Number(tot!.engagements), saves: Number(tot!.saves), pin_clicks: Number(tot!.pin_clicks), outbound_clicks: Number(tot!.outbound_clicks) };
  return {
    days,
    accounts: accounts.map((a) => ({ id: a.id, username: a.username, env: a.env, follower_count: a.follower_count, monthly_views: a.monthly_views, status: a.status })),
    totals: { ...t, engagement_rate: rate(t.engagements, t.impressions), save_rate: rate(t.saves, t.impressions), outbound_click_rate: rate(t.outbound_clicks, t.impressions) },
    previous: { impressions: Number(prev!.impressions), saves: Number(prev!.saves), outbound_clicks: Number(prev!.outbound_clicks) },
    daily: numify(daily as any[]),
    top_pins: numify(topPins as any[]),
    boards: numify(boards as any[]),
    published_from_igauto: numify(fromIgauto as any[]),
    pin_stats_period_days: 30,
    last_synced_at: sync?.at ?? null,
  };
}
