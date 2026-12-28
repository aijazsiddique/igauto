/**
 * Read-only live check of Instagram insights for a test server: for each connected account it asks Instagram
 * for every candidate metric one by one (recent reels and posts, account level, audience) and prints what
 * Instagram gives and what it refuses. Changes nothing on Instagram. Prints no tokens.
 *   node dist/server/cli/insights-check.js
 */
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';
import { clientFor, type IgAccountRow } from '../services/accounts.js';
import { kindOf, fetchPostMetrics, derive } from '../services/postInsights.js';
import { accountInsights, audienceInsights } from '../services/insights.js';

const PROBE = ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'reposts', 'total_interactions', 'ig_reels_avg_watch_time',
  'ig_reels_video_view_total_time', 'reels_skip_rate', 'follows', 'profile_visits', 'profile_activity', 'crossposted_views', 'facebook_views',
  'total_views', 'total_likes', 'total_comments', 'plays', 'impressions'];

const short = (s: string) => s.replace(/\s+/g, ' ').slice(0, 140);

async function main() {
  await migrate();
  const tracked = await sql`SELECT a.username, count(DISTINCT tm.media_id)::int AS posts, count(s.id)::int AS snapshots, max(s.captured_at) AS last
    FROM tracked_media tm JOIN ig_accounts a ON a.id = tm.account_id LEFT JOIN media_insight_snapshots s ON s.account_id = tm.account_id AND s.media_id = tm.media_id
    GROUP BY a.username`;
  console.log(`[insights-check] views-over-time tracking: ${JSON.stringify(tracked)}`);
  const accs = await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE status = 'active' ORDER BY created_at`;
  console.log(`[insights-check] ${accs.length} active account(s)`);
  for (const a of accs) {
    const c = clientFor(a);
    console.log(`\n[insights-check] === @${a.username} (login: ${a.api_host}, followers: ${a.followers_count})`);
    let media: any[] = [];
    try {
      media = (await c.listMedia(25))?.data ?? [];
    } catch (err) {
      console.log(`[insights-check] list media failed: ${short((err as Error).message)}`);
    }
    const reels = media.filter((m) => kindOf(m) === 'REELS').slice(0, 2);
    const feed = media.filter((m) => kindOf(m) === 'FEED').slice(0, 1);
    for (const m of [...reels, ...feed]) {
      console.log(`[insights-check] post ${m.id} ${m.media_product_type}/${m.media_type} ${m.timestamp}`);
      for (const metric of PROBE) {
        try {
          const r = await c.mediaInsights(m.id, metric, metric === 'profile_activity' ? { breakdown: 'action_type' } : {});
          const e = r?.data?.[0];
          const v = e?.total_value?.value ?? e?.values?.[0]?.value;
          console.log(`[insights-check]   ${metric} = ${JSON.stringify(v ?? null)}${e?.total_value?.breakdowns ? ' breakdown=' + JSON.stringify(e.total_value.breakdowns[0]?.results ?? []) : ''}`);
        } catch (err) {
          console.log(`[insights-check]   ${metric} REFUSED: ${short((err as Error).message)}`);
        }
      }
      const res = await fetchPostMetrics(c, m.id, kindOf(m), true);
      console.log(`[insights-check]   app result: ${JSON.stringify(res.values)}`);
      console.log(`[insights-check]   derived: ${JSON.stringify(derive(res.values, m.timestamp))}`);
      console.log(`[insights-check]   unavailable: ${Object.keys(res.unavailable).join(', ') || 'none'}`);
    }
    try {
      const ai = await accountInsights(a.id, 28, { refresh: true });
      console.log(`[insights-check] account totals: ${JSON.stringify(ai.totals)}`);
      console.log(`[insights-check] account breakdowns: ${JSON.stringify(ai.breakdowns)}`);
      console.log(`[insights-check] account series: ${Object.entries(ai.series).map(([k, v]) => `${k}=${(v as any[]).length} days`).join(', ')}`);
      console.log(`[insights-check] account errors: ${JSON.stringify(Object.fromEntries(Object.entries(ai.errors).map(([k, v]) => [k, short(String(v))])))}`);
    } catch (err) {
      console.log(`[insights-check] account insights failed: ${short((err as Error).message)}`);
    }
    try {
      const au = await audienceInsights(a.id, 'this_month', { refresh: true });
      const sizes = (o: any) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Object.keys(v as any).length]));
      console.log(`[insights-check] audience followers: ${JSON.stringify(sizes(au.followers))} engaged: ${JSON.stringify(sizes(au.engaged_audience))}`);
      console.log(`[insights-check] online followers days: ${au.online_followers.days.length} busiest: ${au.online_followers.busiest_hours}`);
      console.log(`[insights-check] audience errors: ${JSON.stringify(Object.fromEntries(Object.entries(au.errors).map(([k, v]) => [k, short(String(v))])))}`);
    } catch (err) {
      console.log(`[insights-check] audience failed: ${short((err as Error).message)}`);
    }
  }
}

main()
  .catch((err) => {
    console.error('[insights-check] failed:', err?.message ?? err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
