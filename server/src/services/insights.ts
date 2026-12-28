import { sql } from '../db.js';
import { getAccount, clientFor, handleGraphError } from './accounts.js';
import { GraphError } from '../graph.js';
import { accountInWs, inWs } from '../context.js';
import { entryBreakdown } from './postInsights.js';

/** Internal automation analytics from the events table */
export async function overview(opts: { accountId?: string; days?: number }) {
  const days = Math.min(Math.max(opts.days ?? 30, 1), 365);
  const acc = opts.accountId ?? null;
  const since = sql`now() - ${days + ' days'}::interval`;
  const [totals] = await sql`
    SELECT
      count(*) FILTER (WHERE type = 'message.received')::int AS messages_received,
      count(*) FILTER (WHERE type = 'message.sent')::int AS messages_sent,
      count(*) FILTER (WHERE type = 'comment.received')::int AS comments_received,
      count(*) FILTER (WHERE type = 'automation.triggered')::int AS automations_triggered,
      count(*) FILTER (WHERE type = 'flow.button_clicked')::int AS button_clicks,
      count(*) FILTER (WHERE type = 'contact.created')::int AS new_contacts,
      count(*) FILTER (WHERE type = 'flow.completed')::int AS flows_completed
    FROM events WHERE created_at > ${since} AND (${acc}::uuid IS NULL OR account_id = ${acc}::uuid) AND ${accountInWs('account_id')}`;
  // One row per day (including days with no events), so charts have an even time axis
  const daily = await sql`
    WITH d AS (
      SELECT generate_series(date_trunc('day', now()) - ${days - 1 + ' days'}::interval, date_trunc('day', now()), interval '1 day') AS day
    )
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
      count(e.id) FILTER (WHERE e.type = 'message.received')::int AS received,
      count(e.id) FILTER (WHERE e.type = 'message.sent')::int AS sent,
      count(e.id) FILTER (WHERE e.type = 'automation.triggered')::int AS triggered,
      count(e.id) FILTER (WHERE e.type = 'contact.created')::int AS new_contacts
    FROM d LEFT JOIN events e
      ON e.created_at >= d.day AND e.created_at < d.day + interval '1 day'
      AND (${acc}::uuid IS NULL OR e.account_id = ${acc}::uuid)
      AND ${accountInWs('e.account_id')}
    GROUP BY d.day ORDER BY d.day`;
  const topAutomations = await sql`
    SELECT a.id, a.name, a.trigger_type, count(e.id)::int AS triggered
    FROM automations a LEFT JOIN events e ON e.automation_id = a.id AND e.type = 'automation.triggered' AND e.created_at > ${since}
    WHERE (${acc}::uuid IS NULL OR a.account_id IS NULL OR a.account_id = ${acc}::uuid)
      AND ${inWs('a.workspace_id')}
    GROUP BY a.id ORDER BY triggered DESC LIMIT 10`;
  const [contacts] = await sql`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE last_inbound_at > now() - interval '24 hours')::int AS in_window
    FROM contacts WHERE (${acc}::uuid IS NULL OR account_id = ${acc}::uuid) AND ${accountInWs('account_id')}`;
  return { days, totals, daily, top_automations: topAutomations, contacts };
}

export { mediaInsights } from './postInsights.js';

const ACCOUNT_TOTALS = ['reach', 'views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'saves', 'shares', 'replies', 'reposts', 'follows_and_unfollows', 'profile_links_taps', 'profile_views', 'website_clicks'];
const ACCOUNT_BREAKDOWNS: { metrics: string[]; breakdown: string; alt?: string }[] = [
  { metrics: ['reach', 'likes', 'comments', 'saves', 'shares', 'total_interactions', 'views'], breakdown: 'media_product_type' },
  { metrics: ['reach'], breakdown: 'follow_type' },
  { metrics: ['views'], breakdown: 'follower_type', alt: 'follow_type' },
  { metrics: ['follows_and_unfollows'], breakdown: 'follow_type' },
  { metrics: ['profile_links_taps'], breakdown: 'contact_button_type' },
];

const accCache = new Map<string, { at: number; data: any }>();

function hard(err: unknown) {
  return err instanceof GraphError && (err.isAuthError || err.isRateLimit);
}

/** Ask for several metrics in one call; if Instagram refuses the batch, ask one by one. */
async function batchInsights(client: ReturnType<typeof clientFor>, metrics: string[], params: Record<string, any>, errors: Record<string, string>, errKey = (m: string) => m) {
  const out: Record<string, any> = {};
  try {
    const r = await client.accountInsights(metrics.join(','), params);
    for (const e of r?.data ?? []) out[e.name] = e;
    return out;
  } catch (err) {
    if (hard(err)) throw err;
    if (metrics.length === 1) {
      errors[errKey(metrics[0]!)] = (err as Error).message;
      return out;
    }
  }
  for (const m of metrics) {
    try {
      const r = await client.accountInsights(m, params);
      const e = (r?.data ?? []).find((x: any) => x.name === m) ?? r?.data?.[0];
      if (e) out[m] = e;
    } catch (err) {
      if (hard(err)) throw err;
      errors[errKey(m)] = (err as Error).message;
    }
  }
  return out;
}

/** Every account-level metric Instagram gives for the period, with breakdowns and daily series. Each part is fetched so one unsupported metric does not break the rest. */
export async function accountInsights(accountId: string, days = 28, opts: { refresh?: boolean } = {}) {
  const a = await getAccount(accountId);
  const d = Math.min(Math.max(Math.round(days) || 28, 1), 30);
  const key = `${a.id}:${d}`;
  const hit = accCache.get(key);
  if (!opts.refresh && hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
  const client = clientFor(a);
  const until = Math.floor(Date.now() / 1000);
  const since = until - d * 86400;
  const totals: Record<string, number | null> = {};
  const breakdowns: Record<string, Record<string, Record<string, number>>> = {};
  const errors: Record<string, string> = {};
  const base = { period: 'day', metric_type: 'total_value', since, until };
  try {
    const t = await batchInsights(client, ACCOUNT_TOTALS, base, errors);
    for (const m of ACCOUNT_TOTALS) {
      const v = t[m]?.total_value?.value;
      totals[m] = typeof v === 'number' ? v : null;
    }
    for (const b of ACCOUNT_BREAKDOWNS) {
      const errKey = (m: string) => `${m} by ${b.breakdown}`;
      let got = await batchInsights(client, b.metrics, { ...base, breakdown: b.breakdown }, errors, errKey);
      if (b.alt && !Object.keys(got).length) {
        const altErrors: Record<string, string> = {};
        got = await batchInsights(client, b.metrics, { ...base, breakdown: b.alt }, altErrors);
        if (Object.keys(got).length) for (const m of b.metrics) delete errors[errKey(m)];
      }
      for (const [m, e] of Object.entries(got)) {
        const br = entryBreakdown(e);
        if (Object.keys(br).length) (breakdowns[m] ??= {})[b.breakdown] = br;
      }
    }
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
  const series: Record<string, { date: string; value: number }[]> = {};
  for (const m of ['reach', 'follower_count']) {
    try {
      const r = await client.accountInsights(m, { period: 'day', ...(m === 'reach' ? { metric_type: 'time_series' } : {}), since, until });
      series[m] = (r?.data?.[0]?.values ?? []).map((v: any) => ({ date: String(v.end_time).slice(0, 10), value: v.value }));
    } catch (err) {
      if (hard(err)) {
        await handleGraphError(a, err);
        throw err;
      }
      errors[`${m} daily`] = (err as Error).message;
    }
  }
  let profile: any = {};
  try {
    profile = await client.me();
  } catch {}
  const data = {
    account: {
      id: a.id,
      username: a.username,
      followers_count: profile.followers_count ?? a.followers_count,
      follows_count: profile.follows_count ?? null,
      media_count: profile.media_count ?? a.media_count,
    },
    days: d,
    since: new Date(since * 1000).toISOString(),
    until: new Date(until * 1000).toISOString(),
    totals,
    breakdowns,
    series,
    follower_series: series.follower_count ?? [],
    errors,
    notes: [
      'Organic results; Instagram can take up to 48 hours to finish counting.',
      'follower_count, follows_and_unfollows and follower demographics need 100+ followers.',
      'Instagram does not give where views came from (Reels tab, Explore). Content type and follower vs non-follower splits are the closest.',
    ],
  };
  accCache.set(key, { at: Date.now(), data });
  return data;
}

const DEMO_BREAKDOWNS = ['age', 'gender', 'country', 'city'];

/** Audience: followers and engaged accounts by age, gender, country and city, plus when followers are online. */
export async function audienceInsights(accountId: string, timeframe: 'this_week' | 'this_month' = 'this_month', opts: { refresh?: boolean } = {}) {
  const a = await getAccount(accountId);
  const tf = timeframe === 'this_week' ? 'this_week' : 'this_month';
  const key = `aud:${a.id}:${tf}`;
  const hit = accCache.get(key);
  if (!opts.refresh && hit && Date.now() - hit.at < 30 * 60_000) return hit.data;
  const client = clientFor(a);
  const out: Record<string, Record<string, Record<string, number>>> = { follower_demographics: {}, engaged_audience_demographics: {} };
  const errors: Record<string, string> = {};
  try {
    for (const metric of ['follower_demographics', 'engaged_audience_demographics']) {
      for (const b of DEMO_BREAKDOWNS) {
        try {
          const r = await client.accountInsights(metric, { period: 'lifetime', metric_type: 'total_value', timeframe: tf, breakdown: b });
          const e = (r?.data ?? []).find((x: any) => x.name === metric) ?? r?.data?.[0];
          const br = entryBreakdown(e);
          if (Object.keys(br).length) out[metric]![b] = Object.fromEntries(Object.entries(br).sort((x, y) => y[1] - x[1]));
          else errors[`${metric} by ${b}`] = 'No data (Instagram needs 100+ followers or 100+ engaged accounts in the period)';
        } catch (err) {
          if (hard(err)) throw err;
          errors[`${metric} by ${b}`] = (err as Error).message;
        }
      }
    }
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
  // When followers are online: one map of hour -> followers per day, for up to 30 days
  let online: { date: string; hours: Record<string, number> }[] = [];
  let onlineAvg: { hour: number; followers: number }[] = [];
  try {
    const until = Math.floor(Date.now() / 1000);
    const r = await client.accountInsights('online_followers', { period: 'lifetime', since: until - 30 * 86400, until });
    online = (r?.data?.[0]?.values ?? [])
      .filter((v: any) => v?.value && typeof v.value === 'object' && Object.keys(v.value).length)
      .map((v: any) => ({ date: String(v.end_time).slice(0, 10), hours: v.value }));
    if (online.length) {
      const sum = new Array(24).fill(0);
      for (const day of online) for (const [h, n] of Object.entries(day.hours)) sum[Number(h)] += Number(n) || 0;
      onlineAvg = sum.map((s, h) => ({ hour: h, followers: Math.round(s / online.length) }));
    } else errors.online_followers = 'No data (Instagram needs 100+ followers)';
  } catch (err) {
    if (hard(err)) {
      await handleGraphError(a, err);
      throw err;
    }
    errors.online_followers = (err as Error).message;
  }
  const best = [...onlineAvg].sort((x, y) => y.followers - x.followers).slice(0, 3).map((x) => x.hour);
  const data = {
    account: { id: a.id, username: a.username },
    timeframe: tf,
    followers: out.follower_demographics,
    engaged_audience: out.engaged_audience_demographics,
    online_followers: { days: online, average_by_hour: onlineAvg, busiest_hours: best, hour_note: 'Hours (0-23) are as Instagram reports them.' },
    errors,
    notes: [
      'Instagram shows at most the top 45 values per breakdown, so totals can be below your follower count.',
      'Engaged audience = accounts that interacted with your content in the period.',
      'Instagram gives audience data for the whole account only, not per post.',
    ],
  };
  accCache.set(key, { at: Date.now(), data });
  return data;
}
