/**
 * Live check of the competitor tracker against the real Instagram API, for a test server.
 * Creates (or reuses) the niche "Live check", adds the usernames given as arguments, scans them once
 * right away and prints a summary. Prints no tokens.
 *   node dist/server/cli/competitor-check.js money_lied salarysplit
 */
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';
import * as C from '../services/competitors.js';

async function main() {
  await migrate();
  const usernames = process.argv.slice(2);
  if (!usernames.length) throw new Error('Give usernames to check');
  const accounts = await sql`SELECT username, api_host, status FROM ig_accounts ORDER BY created_at`;
  console.log('accounts:', JSON.stringify(accounts));
  const [existing] = await sql`SELECT id FROM competitor_niches WHERE name = 'Live check'`;
  const nicheId = existing?.id ?? (await C.createNiche({ name: 'Live check', target_count: usernames.length, posts_per_scan: 30 }, { discover: false })).id;
  console.log('add:', JSON.stringify(await C.addCompetitors(nicheId, usernames, 'manual')));
  const stats = await C.runScan(nicheId, 'manual');
  console.log('scan:', JSON.stringify(stats));
  const comps = await C.listCompetitors(nicheId);
  for (const c of comps as any[]) {
    console.log(`page @${c.username}: status=${c.status} source=${c.data_source} followers=${c.followers_count} posts=${c.post_count} outliers=${c.outlier_count} best=${c.best_score ?? '-'}${c.status_message ? ' msg=' + c.status_message : ''}`);
  }
  const outs = await C.listPosts({ nicheId, outliersOnly: true, limit: 10 });
  for (const p of outs as any[]) {
    console.log(`outlier @${p.username} ${p.outlier_score}x ${p.metric} views=${p.view_count ?? '-'} likes=${p.like_count ?? '-'} comments=${p.comments_count ?? '-'} ${p.permalink}`);
  }
  const [{ n }] = (await sql`SELECT count(*)::int AS n FROM competitor_posts WHERE niche_id = ${nicheId} AND view_count IS NOT NULL`) as any;
  console.log('posts with view_count:', n);
  console.log('LIVE CHECK DONE');
}

main()
  .catch((err) => {
    console.error('LIVE CHECK FAILED:', err?.message ?? err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
