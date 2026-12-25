import { sql } from '../db.js';
import { getAccount, clientFor, handleGraphError } from './accounts.js';
import { GraphError } from '../graph.js';
import { accountInWs, inWs } from '../context.js';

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

/** Instagram account insights straight from the Graph API. Each metric is fetched separately so one unsupported metric does not break the rest. */
export async function accountInsights(accountId: string, days = 28) {
  const a = await getAccount(accountId);
  const client = clientFor(a);
  const until = Math.floor(Date.now() / 1000);
  const since = until - Math.min(days, 30) * 86400;
  const totals: Record<string, number | null> = {};
  const errors: Record<string, string> = {};
  for (const metric of ['reach', 'views', 'profile_views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'shares', 'saves', 'follows_and_unfollows', 'website_clicks']) {
    try {
      const r = await client.accountInsights(metric, { period: 'day', metric_type: 'total_value', since, until });
      totals[metric] = r?.data?.[0]?.total_value?.value ?? null;
    } catch (err) {
      if (err instanceof GraphError && err.isAuthError) {
        await handleGraphError(a, err);
        throw err;
      }
      errors[metric] = (err as Error).message;
    }
  }
  let followerSeries: { date: string; value: number }[] = [];
  try {
    const r = await client.accountInsights('follower_count', { period: 'day', since, until });
    followerSeries = (r?.data?.[0]?.values ?? []).map((v: any) => ({ date: String(v.end_time).slice(0, 10), value: v.value }));
  } catch (err) {
    errors.follower_count = (err as Error).message;
  }
  return { account: { id: a.id, username: a.username, followers_count: a.followers_count }, days: Math.min(days, 30), totals, follower_series: followerSeries, errors };
}

export async function mediaInsights(accountId: string, mediaId: string) {
  const a = await getAccount(accountId);
  const client = clientFor(a);
  const out: Record<string, number | null> = {};
  for (const m of ['reach', 'views', 'likes', 'comments', 'shares', 'saved', 'total_interactions']) {
    try {
      const r = await client.mediaInsights(mediaId, m);
      out[m] = r?.data?.[0]?.values?.[0]?.value ?? r?.data?.[0]?.total_value?.value ?? null;
    } catch {
      out[m] = null;
    }
  }
  return out;
}
