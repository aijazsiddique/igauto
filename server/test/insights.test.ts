import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startMockGraph, MockGraph } from './mock-graph.js';

let mock: MockGraph;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let apiKey = '';
let accountId = '';
const APP_SECRET = 'abcdef0123456789abcdef0123456789';
const IG_ID = '17841400000000001';

function sign(body: string) {
  return 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(body).digest('hex');
}
async function webhook(payload: unknown) {
  const body = JSON.stringify(payload);
  return app.inject({ method: 'POST', url: '/webhooks/instagram', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) } });
}
function api(method: string, url: string, payload?: unknown, ck = cookie) {
  return app.inject({ method, url: `/api/v1${url}`, payload: payload as any, headers: { cookie: ck, 'x-requested-with': 'igauto' } });
}
let midN = 0;
function dm(from: string, text: string) {
  return webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ID }, timestamp: Date.now(), message: { mid: `m${++midN}_${from}`, text } }] }] });
}
function tap(from: string, title: string, payload: string) {
  return webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: IG_ID }, timestamp: Date.now(), postback: { mid: `pb${++midN}_${from}`, title, payload } }] }] });
}
function comment(from: string, id: string, text: string) {
  return webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), changes: [{ field: 'comments', value: { from: { id: from, username: `fan${from}` }, media: { id: 'media_1' }, id, text } }] }] });
}
function sends() {
  return mock.calls.filter((c) => c.path.endsWith('/messages') && c.method === 'POST');
}
/** Messages sent to one person (by IGSID or private reply to one of their comments) */
function sendsTo(igsid: string, commentIds: string[] = []) {
  return sends().filter((c) => c.body.recipient?.id === igsid || commentIds.includes(c.body.recipient?.comment_id));
}
function textOf(call: any): string {
  return call.body.message?.text ?? call.body.message?.attachment?.payload?.text ?? '';
}
function buttonUrl(call: any): string | undefined {
  return call.body.message?.attachment?.payload?.buttons?.find((b: any) => b.type === 'web_url')?.url;
}
const rpc = (key: string, body: unknown) =>
  app.inject({ method: 'POST', url: '/mcp', payload: body as any, headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' } });
async function tool(name: string, args: any) {
  const r = await rpc(apiKey, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.statusCode, 200, r.body);
  const res = r.json().result;
  return { isError: !!res.isError, text: res.content[0].text as string, data: res.isError ? null : JSON.parse(res.content[0].text) };
}

before(async () => {
  mock = await startMockGraph();
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.IG_OAUTH_BASE_URL = mock.url;
  process.env.IG_API_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.FB_OAUTH_BASE_URL = mock.url + '/fb';
  process.env.PUBLIC_URL = 'https://igauto.test';
  process.env.LOG_LEVEL = 'error';
  process.env.UPLOAD_DIR = '/tmp/igauto-test-uploads';
  const db = await import('../src/db.js');
  sql = db.sql;
  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const { migrate } = await import('../src/migrate.js');
  await migrate();
  (await import('../src/context.js')).resetContextCache();
  const { buildApp } = await import('../src/app.js');
  app = await buildApp();
  await app.ready();
  ({ drainJobs } = await import('../src/jobs.js'));
  await import('../src/services/postInsights.js');

  let r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', name: 'Aijaz' } });
  assert.equal(r.statusCode, 200, r.body);
  cookie = String(r.headers['set-cookie']).split(';')[0]!;
  r = await api('PUT', '/settings/meta-app', { app_id: '1234567890123', app_secret: APP_SECRET });
  assert.equal(r.statusCode, 200, r.body);
  r = await app.inject({ method: 'GET', url: '/oauth/instagram/start', headers: { cookie } });
  const state = new URL(r.headers.location).searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=mock-code-123&state=${state}`, headers: { cookie } });
  assert.match(r.headers.location, /connected=demo_shop/);
  accountId = (await api('GET', '/accounts')).json()[0].id;
  apiKey = (await api('POST', '/api-keys', { name: 'agent' })).json().key;
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
});


test('reel insights: every metric, rates, unsupported metrics learned, not-in-API list', async () => {
  mock.state.postedAt['media_2'] = new Date(Date.now() - 2 * 3600_000).toISOString();
  mock.reset();
  let r = await api('GET', `/accounts/${accountId}/media/media_2/insights`);
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json();
  assert.equal(d.kind, 'REELS');
  assert.equal(d.metrics.views, 1000);
  assert.equal(d.metrics.ig_reels_avg_watch_time, 6500);
  assert.equal(d.metrics.ig_reels_video_view_total_time, 6500000);
  assert.equal(d.metrics.reels_skip_rate, 42.5);
  assert.equal(d.metrics.reposts, 2);
  assert.equal(d.derived.avg_watch_time_seconds, 6.5);
  assert.equal(d.derived.total_watch_time_hours, 1.81);
  assert.equal(d.derived.skip_rate_percent, 42.5);
  assert.equal(d.derived.hold_rate_percent, 57.5);
  assert.equal(d.derived.like_rate_percent, 5);
  assert.equal(d.derived.share_rate_percent, 2);
  assert.equal(d.derived.save_rate_percent, 1);
  assert.equal(d.derived.engagement_rate_by_reach_percent, 10.88);
  assert.equal(d.derived.views_per_account_reached, 1.25);
  assert.ok(d.derived.avg_views_per_hour_since_posted > 400 && d.derived.avg_views_per_hour_since_posted < 600);
  // the fake API refuses follows / profile_visits on reels: reported, not faked
  assert.ok(d.unavailable.follows, 'follows reported as unavailable');
  assert.equal(d.metrics.follows, undefined);
  assert.equal(d.derived.follows_per_1000_views, null);
  assert.match(d.unavailable.facebook_views, /Facebook/);
  assert.match(d.unavailable.crossposted_views, /Not shared to Facebook/);
  assert.equal(d.not_in_api.length, 4);
  assert.match(JSON.stringify(d.not_in_api), /Explore/);
  // timeline started with this first snapshot
  assert.equal(d.timeline.points.length, 1);
  assert.equal(d.timeline.points[0].views, 1000);
  // second time: Instagram's refusal of follows on reels is remembered, so the batch goes through in one call
  mock.reset();
  r = await api('GET', `/accounts/${accountId}/media/media_2/insights?timeline=false`);
  const core = mock.calls.filter((c) => c.path === '/media_2/insights' && String(c.query.metric).includes('views,reach'));
  assert.equal(core.length, 1, 'one batched call');
  assert.ok(!String(core[0]!.query.metric).includes('follows'));
  assert.match(r.json().unavailable.follows, /does not give follows/);
  assert.equal(r.json().timeline, undefined);
});

test('feed post insights: follows, profile visits and profile actions breakdown', async () => {
  const r = await api('GET', `/accounts/${accountId}/media/media_1/insights`);
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json();
  assert.equal(d.kind, 'FEED');
  assert.equal(d.metrics.follows, 4);
  assert.equal(d.metrics.profile_visits, 12);
  assert.deepEqual(d.breakdowns.profile_activity, { BIO_LINK_CLICKED: 7, EMAIL: 2 });
  assert.equal(d.derived.follows_per_1000_views, 4);
  assert.equal(d.metrics.ig_reels_avg_watch_time, undefined, 'no reel metrics on a photo');
});

test('Unified login asks for paid totals too', async () => {
  const { IgClient } = await import('../src/graph.js');
  const P = await import('../src/services/postInsights.js');
  const res = await P.fetchPostMetrics(new IgClient(IG_ID, 'tok', 'facebook'), 'media_1', 'FEED', true);
  assert.equal(res.values.total_views, 1100);
  assert.equal(res.values.total_likes, 55);
  const ig = await P.fetchPostMetrics(new IgClient(IG_ID, 'tok', 'instagram'), 'media_1', 'FEED', true);
  assert.equal(ig.values.total_views, undefined);
});

test('post list compares posts with rates', async () => {
  let r = await api('GET', `/accounts/${accountId}/post-insights?limit=10`);
  assert.equal(r.statusCode, 200, r.body);
  const posts = r.json().posts;
  assert.equal(posts.length, 2);
  const reel = posts.find((p: any) => p.id === 'media_2');
  assert.equal(reel.kind, 'REELS');
  assert.equal(reel.derived.avg_watch_time_seconds, 6.5);
  assert.equal(reel.metrics.reels_skip_rate, 42.5);
  r = await api('GET', `/accounts/${accountId}/post-insights?type=reels&refresh=1`);
  assert.deepEqual(r.json().posts.map((p: any) => p.id), ['media_2']);
});

test('views over time: background snapshots, views per hour and buckets', async () => {
  const P = await import('../src/services/postInsights.js');
  await sql`DELETE FROM media_insight_snapshots`;
  await sql`DELETE FROM tracked_media`;
  mock.state.postedAt['media_2'] = new Date(Date.now() - 5 * 60_000).toISOString();
  mock.state.extraViews['media_2'] = 0;
  await sql`UPDATE ig_accounts SET media_checked_at = NULL`;
  let t = await P.tick();
  assert.equal(t.accounts, 1);
  assert.ok(t.taken >= 1, JSON.stringify(t));
  const [tm] = await sql`SELECT * FROM tracked_media WHERE media_id = 'media_2'`;
  assert.ok(tm, 'reel tracked');
  assert.ok(new Date(tm.next_snapshot_at).getTime() - Date.now() > 50 * 60_000, 'next snapshot in about an hour');
  // pretend first snapshot was at 1h of age: re-write ages directly
  await sql`UPDATE media_insight_snapshots SET age_hours = 1, views = 300 WHERE media_id = 'media_2'`;
  mock.state.extraViews['media_2'] = 500; // 1500 views now
  await sql`UPDATE tracked_media SET next_snapshot_at = now() - interval '1 minute' WHERE media_id = 'media_2'`;
  await sql`UPDATE ig_accounts SET media_checked_at = now()`;
  t = await P.tick();
  assert.equal(t.taken, 1);
  await sql`UPDATE media_insight_snapshots SET age_hours = 3 WHERE media_id = 'media_2' AND views = 1500`;
  const r = await api('GET', `/accounts/${accountId}/media/media_2/timeline`);
  assert.equal(r.statusCode, 200, r.body);
  const tl = r.json();
  assert.equal(tl.points.length, 2);
  assert.equal(tl.points[1].views_gained, 1200);
  assert.equal(tl.points[1].views_per_hour, 600);
  const b1 = tl.buckets.find((b: any) => b.hours === 1);
  const b3 = tl.buckets.find((b: any) => b.hours === 3);
  const b24 = tl.buckets.find((b: any) => b.hours === 24);
  assert.equal(b1.views, 300);
  assert.equal(b3.views, 1500);
  assert.equal(b24.views, null);
  assert.equal(b24.reason, 'not reached yet');
  // tracking can be turned off
  let s = await api('PUT', `/accounts/${accountId}/post-tracking`, { enabled: false });
  assert.equal(s.json().post_tracking, false);
  await sql`UPDATE tracked_media SET next_snapshot_at = now() - interval '1 minute'`;
  t = await P.tick();
  assert.equal(t.taken, 0);
  s = await api('PUT', `/accounts/${accountId}/post-tracking`, { enabled: true });
  assert.equal((await api('GET', `/accounts/${accountId}/post-tracking`)).json().post_tracking, true);
});

test('account insights: totals, breakdowns, daily series; one refused metric does not break the rest', async () => {
  const r = await api('GET', `/accounts/${accountId}/insights?days=7&refresh=1`);
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json();
  assert.equal(d.totals.reach, 100);
  assert.equal(d.totals.reposts, 100);
  assert.equal(d.totals.website_clicks, null);
  assert.ok(d.errors.website_clicks, 'refused metric listed');
  assert.deepEqual(d.breakdowns.reach.media_product_type, { REELS: 60, FEED: 40, STORY: 20 });
  assert.deepEqual(d.breakdowns.reach.follow_type, { FOLLOWER: 60, NON_FOLLOWER: 40 });
  assert.deepEqual(d.breakdowns.views.follower_type, { FOLLOWER: 60, NON_FOLLOWER: 40 }, 'falls back to follow_type');
  assert.ok(!d.errors['views by follower_type']);
  assert.deepEqual(d.breakdowns.profile_links_taps.contact_button_type, { BOOK_NOW: 60, EMAIL: 40 });
  assert.equal(d.series.reach.length, 2);
  assert.equal(d.follower_series.length, 2);
  assert.equal(d.days, 7);
});

test('audience: demographics and online followers', async () => {
  const r = await api('GET', `/accounts/${accountId}/audience?timeframe=this_week`);
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json();
  assert.equal(d.timeframe, 'this_week');
  assert.deepEqual(d.followers.country, { IN: 60, QA: 40, US: 20 });
  assert.deepEqual(d.engaged_audience.gender, { F: 60, M: 40 });
  assert.ok(d.followers.age && d.followers.city);
  assert.equal(d.online_followers.days.length, 2, 'empty days skipped');
  assert.equal(d.online_followers.average_by_hour[21].followers, 110);
  assert.deepEqual(d.online_followers.busiest_hours, [21, 20, 0]);
});

test('MCP insight tools', async () => {
  const names = (await rpc(apiKey, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json().result.tools.map((t: any) => t.name);
  for (const n of ['get_media_insights', 'list_post_insights', 'get_post_timeline', 'set_post_tracking', 'get_account_insights', 'get_audience_insights']) assert.ok(names.includes(n), n);
  let x = await tool('get_media_insights', { account: '@demo_shop', media_id: 'media_2' });
  assert.equal(x.data.derived.skip_rate_percent, 42.5);
  assert.ok(x.data.timeline.buckets.length > 5);
  x = await tool('list_post_insights', { account: '@demo_shop', type: 'reels' });
  assert.equal(x.data.posts[0].id, 'media_2');
  x = await tool('get_post_timeline', { account: '@demo_shop', media_id: 'media_2' });
  assert.ok(x.data.points.length >= 1);
  x = await tool('get_account_insights', { account: '@demo_shop', days: 14 });
  assert.ok(x.data.breakdowns.reach);
  x = await tool('get_audience_insights', { account: '@demo_shop' });
  assert.equal(x.data.timeframe, 'this_month');
  x = await tool('set_post_tracking', { account: '@demo_shop', enabled: true });
  assert.equal(x.data.post_tracking, true);
});
