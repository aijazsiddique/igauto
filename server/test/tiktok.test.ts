import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { startMockGraph, MockGraph } from './mock-graph.js';
import { startMockTikTok, MockTikTok } from './mock-tiktok.js';
import { startMockApify, MockApify } from './mock-apify.js';

const UPLOADS = '/tmp/igauto-test-uploads-tiktok';
let mock: MockGraph;
let tt: MockTikTok;
let ap: MockApify;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let apiKey = '';
let accId = '';
const BIG = '7312345678901234567';

function api(method: string, url: string, payload?: unknown, ck = cookie) {
  return app.inject({ method, url: `/api/v1${url}`, payload: payload as any, headers: { cookie: ck, 'x-requested-with': 'igauto' } });
}
const rpc = (key: string, body: unknown) =>
  app.inject({ method: 'POST', url: '/mcp', payload: body as any, headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' } });
async function tool(name: string, args: any) {
  const r = await rpc(apiKey, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.statusCode, 200, r.body);
  const res = r.json().result;
  return { isError: !!res.isError, text: res.content[0].text as string, data: res.isError ? null : JSON.parse(res.content[0].text) };
}
const ttCalls = (path: string) => tt.calls.filter((c) => c.path === path);
async function runDue(prefix = 'tiktok.') {
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type LIKE ${prefix + '%'} AND type NOT IN ('tiktok.insights.tick', 'tiktok.comments.poll', 'tiktok.refresh_tokens')`;
  await drainJobs();
}
function signed(payload: unknown, secret = tt.state.secret, t = Math.floor(Date.now() / 1000)) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const s = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return { body, header: `t=${t},s=${s}` };
}

before(async () => {
  await fs.rm(UPLOADS, { recursive: true, force: true });
  mock = await startMockGraph();
  tt = await startMockTikTok(0, UPLOADS);
  ap = await startMockApify();
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.IG_OAUTH_BASE_URL = mock.url;
  process.env.IG_API_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.FB_OAUTH_BASE_URL = mock.url + '/fb';
  process.env.TIKTOK_API_BASE_URL = tt.apiBase;
  process.env.TIKTOK_AUTH_BASE_URL = 'https://www.tiktok.com';
  process.env.APIFY_BASE_URL = ap.url;
  process.env.COMPETITOR_SCAN_GAP_MS = '0';
  process.env.PUBLIC_URL = 'https://igauto.test';
  process.env.LOG_LEVEL = 'error';
  process.env.UPLOAD_DIR = UPLOADS;
  process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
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
  await import('../src/services/tiktokInsights.js');
  await import('../src/services/competitors.js');

  const r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', name: 'Aijaz' } });
  assert.equal(r.statusCode, 200, r.body);
  cookie = String(r.headers['set-cookie']).split(';')[0]!;
  apiKey = (await api('POST', '/api-keys', { name: 'agent' })).json().key;
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
  await tt?.close();
  await ap?.close();
});

const AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize?client_key=7400000000000000001&scope=user.info.basic%2Cvideo.publish&response_type=code&redirect_uri=https%3A%2F%2Figauto.test%2Foauth%2Ftiktok%2Fcallback%2F';

test('TikTok app settings: owner saves app ID, secret and authorization URL; bad URLs are refused; privacy page mentions TikTok', async () => {
  let r = await api('GET', '/settings/tiktok-app');
  assert.equal(r.json().configured, false);
  assert.equal(r.json().redirect_uri, 'https://igauto.test/oauth/tiktok/callback/', 'TikTok redirect URIs end with a slash');
  assert.equal(r.json().webhook_url, 'https://igauto.test/webhooks/tiktok');
  r = await app.inject({ method: 'GET', url: '/oauth/tiktok/start', headers: { cookie } });
  assert.match(r.headers.location, /\/tiktok\?tab=accounts&error=/);

  r = await api('PUT', '/settings/tiktok-app', { app_id: tt.state.appId });
  assert.equal(r.statusCode, 400, 'secret needed the first time');
  r = await api('PUT', '/settings/tiktok-app', { app_id: tt.state.appId, secret: tt.state.secret, auth_url: 'https://evil.example.com/v2/auth/authorize?x=1' });
  assert.equal(r.statusCode, 400, 'only tiktok.com authorization URLs');
  r = await api('PUT', '/settings/tiktok-app', { app_id: tt.state.appId, secret: tt.state.secret, auth_url: AUTH_URL.replace('igauto.test', 'other.site') });
  assert.equal(r.statusCode, 400, 'redirect must be igauto');
  assert.match(r.json().error ?? r.body, /redirect URL/);
  r = await api('PUT', '/settings/tiktok-app', { app_id: tt.state.appId, secret: tt.state.secret, auth_url: AUTH_URL + '&state=old' });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('GET', '/settings/tiktok-app');
  assert.equal(r.json().configured, true);
  assert.equal(r.json().has_auth_url, true);
  assert.ok(!JSON.stringify(r.json()).includes(tt.state.secret), 'secret never returned');
  const [row] = await sql`SELECT value FROM settings WHERE key = 'tiktok_app'`;
  assert.ok(!JSON.stringify(row.value).includes(tt.state.secret), 'secret stored encrypted');
  assert.ok(!String(row.value.authUrl).includes('state=old'), 'old state removed');

  r = await app.inject({ method: 'GET', url: '/privacy' });
  assert.match(r.body, /TikTok/);
});

test('Media address verification: igauto adds its /media/ prefix, serves TikTok\'s file and gets it verified; webhooks registered', async () => {
  let r = await api('POST', '/settings/tiktok-app/verify-media');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().status, 'verified');
  assert.equal(r.json().url, 'https://igauto.test/media/');
  const prop = [...tt.state.properties.values()][0]!;
  // the file is reachable at /media/<file_name>
  r = await app.inject({ method: 'GET', url: `/media/${prop.file_name}` });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, prop.signature);
  // pressing again does not add the property twice
  r = await api('POST', '/settings/tiktok-app/verify-media');
  assert.equal(r.json().status, 'verified');
  assert.equal(ttCalls('/business/property/add/').length, 1);

  r = await api('POST', '/settings/tiktok-app/webhooks');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(tt.state.webhooks, { VIDEO: 'https://igauto.test/webhooks/tiktok', COMMENT: 'https://igauto.test/webhooks/tiktok' });
  r = await api('GET', '/settings/tiktok-app');
  assert.equal(r.json().media_property.status, 'verified');
  assert.ok(r.json().webhooks.COMMENT);
});

test('OAuth: the login goes to TikTok with igauto\'s state, the callback (with trailing slash) connects the account and reads the profile', async () => {
  let r = await app.inject({ method: 'GET', url: '/oauth/tiktok/start', headers: { cookie } });
  assert.equal(r.statusCode, 302);
  const auth = new URL(r.headers.location);
  assert.equal(auth.host, 'www.tiktok.com');
  assert.equal(auth.searchParams.get('client_key'), tt.state.appId);
  const state = auth.searchParams.get('state')!;
  assert.ok(state && state !== 'old');
  // cancelled
  r = await app.inject({ method: 'GET', url: `/oauth/tiktok/callback/?error=access_denied&state=${state}`, headers: { cookie } });
  assert.match(r.headers.location, /cancelled/);
  // wrong code
  r = await app.inject({ method: 'GET', url: '/oauth/tiktok/start', headers: { cookie } });
  let st = new URL(r.headers.location).searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/tiktok/callback/?auth_code=bad&state=${st}`, headers: { cookie } });
  assert.match(new URL(r.headers.location, 'https://x').searchParams.get('error')!, /did not accept the login/);
  // good
  r = await app.inject({ method: 'GET', url: '/oauth/tiktok/start', headers: { cookie } });
  st = new URL(r.headers.location).searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/tiktok/callback/?auth_code=good-code&state=${st}`, headers: { cookie } });
  assert.match(r.headers.location, /\/tiktok\?tab=accounts&connected=moneydatesclub/);
  const tokenCall = ttCalls('/tt_user/oauth2/token/').at(-1)!;
  assert.equal(tokenCall.body.redirect_uri, 'https://igauto.test/oauth/tiktok/callback/');
  // reuse of state refused
  r = await app.inject({ method: 'GET', url: `/oauth/tiktok/callback/?auth_code=good-code&state=${st}`, headers: { cookie } });
  assert.match(r.headers.location, /expired/);

  r = await api('GET', '/tiktok/accounts');
  const [a] = r.json();
  accId = a.id;
  assert.equal(a.username, 'moneydatesclub');
  assert.equal(a.followers_count, 1520);
  assert.equal(a.is_business_account, true);
  assert.ok(a.audience?.genders?.length, 'audience read');
  assert.deepEqual(a.missing_scopes, []);
  assert.ok(!('access_token_enc' in a));
});

test('Tokens: an expired access token is refreshed before the call; a dead refresh token marks the account', async () => {
  await sql`UPDATE tiktok_accounts SET token_expires_at = now() - interval '1 minute' WHERE id = ${accId}`;
  const before = ttCalls('/tt_user/oauth2/refresh_token/').length;
  let r = await api('POST', `/tiktok/accounts/${accId}/sync`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(ttCalls('/tt_user/oauth2/refresh_token/').length, before + 1);
  // refresh token no longer accepted + access token rejected -> token_expired
  const [row] = await sql`SELECT * FROM tiktok_accounts WHERE id = ${accId}`;
  const saved = new Map(tt.state.refreshTokens);
  tt.state.refreshTokens.clear();
  const tokens = new Map(tt.state.tokens);
  tt.state.tokens.clear();
  r = await api('POST', `/tiktok/accounts/${accId}/sync`);
  assert.equal(r.statusCode, 400);
  let [acc] = await sql`SELECT status FROM tiktok_accounts WHERE id = ${accId}`;
  assert.equal(acc.status, 'token_expired');
  // put things back (reconnect)
  for (const [k, v] of saved) tt.state.refreshTokens.set(k, v);
  for (const [k, v] of tokens) tt.state.tokens.set(k, v);
  await sql`UPDATE tiktok_accounts SET status = 'active', status_message = NULL, access_token_enc = ${row.access_token_enc}, token_expires_at = now() + interval '1 day' WHERE id = ${accId}`;
  [acc] = await sql`SELECT status FROM tiktok_accounts WHERE id = ${accId}`;
  assert.equal(acc.status, 'active');
});

test('Scheduler: video posts publish with the labels and settings, status is followed to the TikTok link, first comment goes on', async () => {
  let r = await api('GET', `/tiktok/accounts/${accId}/publish-settings`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().privacy_level_options, ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY']);
  assert.equal(r.json().stitch_disabled, true);

  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/clip.mp4', 'https://igauto.test/media/b.mp4'] });
  assert.equal(r.statusCode, 400, 'one video only');
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'photo', media_urls: ['https://igauto.test/media/a.jpg'] });
  assert.equal(r.statusCode, 400, 'photo needs a privacy level');
  assert.match(r.body, /privacy/);
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'photo', media_urls: ['https://igauto.test/media/a.jpg'], privacy_level: 'SELF_ONLY', is_branded_content: true });
  assert.equal(r.statusCode, 400, 'branded content can not be private');

  const when = new Date(Date.now() + 3600_000).toISOString();
  r = await api('POST', '/tiktok/posts', {
    account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/clip.mp4'], caption: 'Split rent by income? #budget',
    is_ai_generated: true, is_brand_organic: true, disable_duet: true, thumbnail_offset_ms: 1500, scheduled_at: when, first_comment: 'Comment PLAN for the template',
  });
  assert.equal(r.statusCode, 200, r.body);
  const post = r.json();
  assert.equal(post.status, 'scheduled');
  assert.deepEqual(post.notes, [], 'media address verified: no warning');
  // not due yet
  await drainJobs();
  assert.equal(ttCalls('/business/video/publish/').length, 0);
  await runDue();
  const pub = ttCalls('/business/video/publish/').at(-1)!;
  assert.equal(pub.body.video_url, 'https://igauto.test/media/clip.mp4');
  assert.equal(pub.body.business_id, 'openid-moneydates');
  assert.deepEqual(pub.body.post_info, { caption: 'Split rent by income? #budget', is_brand_organic: true, is_branded_content: false, disable_comment: false, is_ai_generated: true, disable_duet: true, disable_stitch: false, thumbnail_offset: 1500 });
  let [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${post.id}`;
  assert.equal(row.status, 'processing');
  await runDue();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${post.id}`;
  assert.equal(row.status, 'published');
  assert.match(row.post_id, /^\d{19,20}$/);
  assert.equal(row.share_url, `https://www.tiktok.com/@moneydatesclub/video/${row.post_id}`);
  await runDue();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${post.id}`;
  assert.equal(row.first_comment_status, 'posted');
  const c = ttCalls('/business/comment/create/').at(-1)!;
  assert.equal(c.body.video_id, row.post_id);
  assert.equal(c.body.text, 'Comment PLAN for the template');
  // exactly one publish and one comment
  await runDue();
  assert.equal(ttCalls('/business/video/publish/').length, 1);
  assert.equal(ttCalls('/business/comment/create/').length, 1);
});

test('Scheduler: photo posts, drafts to the inbox, TikTok failures with plain reasons, cancel and retry', async () => {
  let r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'photo', media_urls: ['https://igauto.test/media/a.jpg', 'https://igauto.test/media/b.jpg'], privacy_level: 'PUBLIC_TO_EVERYONE', title: 'Our budget', caption: 'Swipe', photo_cover_index: 1, auto_add_music: true });
  assert.equal(r.statusCode, 200, r.body);
  await runDue();
  const photo = ttCalls('/business/photo/publish/').at(-1)!;
  assert.deepEqual(photo.body.photo_images, ['https://igauto.test/media/a.jpg', 'https://igauto.test/media/b.jpg']);
  assert.equal(photo.body.photo_cover_index, 1);
  assert.equal(photo.body.post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.equal(photo.body.post_info.auto_add_music, true);
  await runDue();
  let [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${r.json().id}`;
  assert.equal(row.status, 'published');
  assert.match(row.share_url, /\/photo\//);

  // draft
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/d.mp4'], upload_to_draft: true, first_comment: 'x' });
  assert.equal(r.statusCode, 400, 'no first comment on drafts');
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/d.mp4'], upload_to_draft: true });
  await runDue();
  assert.deepEqual(ttCalls('/business/video/publish/').at(-1)!.body.post_info, { upload_to_draft: true });
  await runDue();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${r.json().id}`;
  assert.equal(row.status, 'sent_to_inbox');

  // TikTok fails the download
  tt.state.nextPublishOutcome = 'fail';
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/bad.mp4'] });
  await runDue();
  await runDue();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${r.json().id}`;
  tt.state.nextPublishOutcome = 'complete';
  assert.equal(row.status, 'failed');
  assert.match(row.error, /frame rate/);
  // retry works
  r = await api('POST', `/tiktok/posts/${row.id}/retry`, {});
  assert.equal(r.statusCode, 200, r.body);
  await runDue();
  await runDue();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${row.id}`;
  assert.equal(row.status, 'published');

  // refused at publish (spam limit): fails at once with a readable message, not retried
  tt.state.failNextPublish = { code: 40002, message: 'spam_risk_too_many_posts' };
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/e.mp4'] });
  const n = ttCalls('/business/video/publish/').length;
  await runDue();
  await runDue();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${r.json().id}`;
  assert.equal(row.status, 'failed');
  assert.match(row.error, /15/);
  assert.equal(ttCalls('/business/video/publish/').length, n + 1);

  // cancel a scheduled one; change another
  r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/f.mp4'], scheduled_at: new Date(Date.now() + 86400_000).toISOString() });
  const id = r.json().id;
  r = await api('PATCH', `/tiktok/posts/${id}`, { caption: 'New caption', first_comment: 'hi' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().caption, 'New caption');
  r = await api('POST', `/tiktok/posts/${id}/cancel`);
  assert.equal(r.json().status, 'cancelled');
  r = await api('POST', `/tiktok/posts/${id}/cancel`);
  assert.equal(r.statusCode, 409);
});

test('Webhooks: signature checked; publish and comment events are applied; 64-bit ids survive', async () => {
  // a post left processing gets completed by the webhook
  tt.state.nextPublishOutcome = 'processing';
  let r = await api('POST', '/tiktok/posts', { account_id: accId, post_type: 'video', media_urls: ['https://igauto.test/media/g.mp4'] });
  tt.state.nextPublishOutcome = 'complete';
  const postId = r.json().id;
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type = 'tiktok.post.publish'`;
  await drainJobs();
  let [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${postId}`;
  assert.equal(row.status, 'processing');

  const bad = signed({ event: 'post.publish.complete' }, 'wrong-secret');
  r = await app.inject({ method: 'POST', url: '/webhooks/tiktok', payload: bad.body, headers: { 'content-type': 'application/json', 'tiktok-signature': bad.header } });
  assert.equal(r.statusCode, 401);

  // content is a JSON string with bare 19-digit numbers
  const content = `{"publish_id":"${row.publish_id}","post_id":${BIG}9,"publish_type":"DIRECT_PUBLISH"}`;
  const ev = signed(`{"client_key":"ck","event":"post.publish.publicly_available","create_time":${Math.floor(Date.now() / 1000)},"user_openid":"openid-moneydates","content":${JSON.stringify(content)}}`);
  r = await app.inject({ method: 'POST', url: '/webhooks/tiktok', payload: ev.body, headers: { 'content-type': 'application/json', 'tiktok-signature': ev.header } });
  assert.equal(r.statusCode, 200, r.body);
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type = 'tiktok.webhook'`;
  await drainJobs();
  [row] = await sql`SELECT * FROM tiktok_posts WHERE id = ${postId}`;
  assert.equal(row.status, 'published');
  assert.equal(row.post_id, `${BIG}9`, 'exact id, no rounding');
  await sql`UPDATE jobs SET status = 'done' WHERE status = 'pending' AND type = 'tiktok.post.status'`;
});

test('Insights: daily account metrics, per-post metrics with rates, retention and traffic sources, snapshots', async () => {
  let r = await api('GET', `/tiktok/accounts/${accId}/insights?days=14&refresh=true`);
  assert.equal(r.statusCode, 200, r.body);
  const ins = r.json();
  assert.ok(ins.daily.length >= 10);
  assert.ok(ins.totals.video_views > 0);
  assert.equal(ins.busiest_hours_utc[0].hour, 20);
  assert.ok(ins.audience.genders);
  const getCall = ttCalls('/business/get/').find((c) => c.query.get('start_date'));
  assert.ok(getCall, 'daily metrics asked with a date range');

  r = await api('GET', `/tiktok/accounts/${accId}/videos?refresh=true&sort=views`);
  assert.equal(r.statusCode, 200, r.body);
  const v = r.json().videos[0];
  assert.equal(v.item_id, `${BIG}1`);
  assert.equal(v.like_rate_pct, 5);
  assert.equal(v.share_rate_pct, 0.31);
  assert.equal(v.full_watch_rate_pct, 31);
  assert.ok(v.avg_watch_share_pct > 40 && v.avg_watch_share_pct < 50);
  const fields = JSON.parse(ttCalls('/business/video/list/').at(-1)!.query.get('fields')!);
  assert.ok(fields.includes('average_time_watched') && fields.includes('impression_sources'));

  r = await api('GET', `/tiktok/accounts/${accId}/videos/${BIG}1`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().impression_sources[0].impression_source, 'For You');
  assert.equal(r.json().retention[1].percentage, 62);
  assert.ok(r.json().timeline.length >= 1, 'a snapshot was saved');

  // MCP
  const t = await tool('list_tiktok_video_insights', { sort: 'views' });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.videos[0].item_id, `${BIG}1`);
  const t2 = await tool('get_tiktok_account_insights', { days: 7 });
  assert.equal(t2.isError, false, t2.text);
  assert.ok(t2.data.daily.length >= 5);
});

test('Comments: inbox, reply, hide; auto-replies fire once on new matching comments (webhook and polling), not on old ones or own', async () => {
  // old comment exists before the auto-reply
  let r = await api('POST', `/tiktok/accounts/${accId}/videos/${BIG}1/comments/fetch`, {});
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json()[0].comment_id, '7400000000000000101');
  r = await api('GET', '/tiktok/comments?unanswered=true');
  assert.equal(r.json().length, 1);

  r = await api('POST', '/tiktok/automations', { name: 'PLAN', keywords: ['plan'], replies: ['Hey {name}, the template link is in my bio!', 'Check my bio {username}!'] });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('POST', '/tiktok/automations', { name: 'bad', replies: ['x'] });
  assert.equal(r.statusCode, 400, 'keywords needed unless "any"');

  // old comment (before the auto-reply) does not fire on polling
  const { pollComments } = await import('../src/services/tiktokComments.js');
  await pollComments();
  assert.equal(ttCalls('/business/comment/reply/create/').length, 0);

  // a new comment arrives by webhook
  const content = `{"comment_id":7400000000000000202,"video_id":${BIG}1,"parent_comment_id":0,"comment_type":"comment","comment_action":"insert","timestamp":${Date.now()},"unique_identifier":"jo.money","text":"I need the PLAN!!"}`;
  const ev = signed(`{"client_key":"ck","event":"comment.update","create_time":${Math.floor(Date.now() / 1000)},"user_openid":"openid-moneydates","content":${JSON.stringify(content)}}`);
  r = await app.inject({ method: 'POST', url: '/webhooks/tiktok', payload: ev.body, headers: { 'content-type': 'application/json', 'tiktok-signature': ev.header } });
  assert.equal(r.statusCode, 200);
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type = 'tiktok.webhook'`;
  await drainJobs();
  const replies = ttCalls('/business/comment/reply/create/');
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.body.comment_id, '7400000000000000202');
  assert.equal(replies[0]!.body.video_id, `${BIG}1`);
  assert.ok(['Hey jo.money, the template link is in my bio!', 'Check my bio @jo.money!'].includes(replies[0]!.body.text), replies[0]!.body.text);

  // the same comment seen again by polling: no second reply
  tt.state.comments[`${BIG}1`]!.push({ comment_id: '7400000000000000202', video_id: `${BIG}1`, user_id: 'u2', unique_identifier: 'jo.money', username: 'jo.money', text: 'I need the PLAN!!', create_time: String(Math.floor(Date.now() / 1000)), owner: false, status: 'PUBLIC' });
  // a new one only polling sees; and the account's own comment with the keyword
  tt.state.comments[`${BIG}1`]!.push({ comment_id: '7400000000000000303', video_id: `${BIG}1`, user_id: 'u3', username: 'kim', display_name: 'Kim', text: 'plan please', create_time: String(Math.floor(Date.now() / 1000)), owner: false, status: 'PUBLIC' });
  tt.state.comments[`${BIG}1`]!.push({ comment_id: '7400000000000000404', video_id: `${BIG}1`, user_id: 'me', username: 'moneydatesclub', text: 'Comment PLAN!', create_time: String(Math.floor(Date.now() / 1000)), owner: true, status: 'PUBLIC' });
  // not a whole word
  tt.state.comments[`${BIG}1`]!.push({ comment_id: '7400000000000000505', video_id: `${BIG}1`, user_id: 'u5', username: 'ana', text: 'planet earth', create_time: String(Math.floor(Date.now() / 1000)), owner: false, status: 'PUBLIC' });
  await pollComments();
  const all = ttCalls('/business/comment/reply/create/');
  assert.equal(all.length, 2, JSON.stringify(all.map((c) => c.body)));
  assert.equal(all[1]!.body.comment_id, '7400000000000000303');

  // manual reply + hide from the inbox
  r = await api('POST', `/tiktok/accounts/${accId}/comments/7400000000000000505/reply`, { text: 'Thanks Ana!' });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('POST', `/tiktok/accounts/${accId}/comments/7400000000000000505/moderate`, { action: 'hide' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(ttCalls('/business/comment/hide/').at(-1)!.body.action, 'HIDE');
  r = await api('POST', `/tiktok/accounts/${accId}/comments/7400000000000000505/moderate`, { action: 'delete' });
  assert.equal(r.statusCode, 400, "can't delete other people's comments");

  const t = await tool('list_tiktok_auto_replies', {});
  assert.equal(t.data[0].fired_count, 2);
  const t2 = await tool('create_tiktok_auto_reply', { name: 'Any', match_type: 'any', replies: ['Thank you!'] });
  assert.equal(t2.isError, false, t2.text);
  assert.match(t2.data.note, /spam/);
  // pausing a keyword auto-reply keeps its keywords and settings (defaults must not overwrite them)
  const kw = t.data.find((a: any) => a.match_type === 'contains');
  const paused = await tool('update_tiktok_auto_reply', { id: kw.id, active: false });
  assert.equal(paused.isError, false, paused.text);
  assert.deepEqual(paused.data.keywords, kw.keywords);
  assert.equal(paused.data.match_type, 'contains');
  assert.equal(paused.data.once_per_user, kw.once_per_user);
});

test('MCP: schedule_tiktok_post and list_tiktok_posts work through the agent key', async () => {
  let t = await tool('schedule_tiktok_post', { post_type: 'video', media_urls: ['https://igauto.test/media/m.mp4'], caption: 'From the agent', scheduled_at: new Date(Date.now() + 7200_000).toISOString(), first_comment: 'First!' });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.source, 'mcp');
  t = await tool('list_tiktok_posts', { status: 'scheduled' });
  assert.ok(t.data.some((p: any) => p.caption === 'From the agent'));
  t = await tool('get_tiktok_publish_settings', {});
  assert.equal(t.data.max_video_post_duration_sec, 600);
  const list = await rpc(apiKey, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = list.json().result.tools.map((x: any) => x.name);
  for (const n of ['list_tiktok_accounts', 'schedule_tiktok_post', 'get_tiktok_video_insights', 'reply_to_tiktok_comment', 'create_tiktok_auto_reply']) assert.ok(names.includes(n), n);
});

test('Competitors: a TikTok niche finds pages through Apify (search + hashtags), scans their videos and marks outliers', async () => {
  await api('PUT', '/settings/apify', { token: ap.state.token, monthlyBudgetUsd: 10 });
  await sql`UPDATE workspaces SET allow_apify = true`;
  const author = (name: string, fans: number) => ({ id: `id_${name}`, name, nickName: name.toUpperCase(), fans, following: 10, video: 50, avatar: `https://p16/${name}.jpg`, signature: 'money tips' });
  const vid = (name: string, fans: number, i: number, plays: number) => ({ id: `${BIG.slice(0, 15)}${name.length}${i}${String(plays).length}`, text: `video ${i} #budget`, createTimeISO: new Date(Date.now() - (i + 2) * 86400_000).toISOString(), authorMeta: author(name, fans), webVideoUrl: `https://www.tiktok.com/@${name}/video/${i}`, diggCount: plays / 10, commentCount: 5, shareCount: 3, collectCount: 4, playCount: plays, videoMeta: { duration: 20, coverUrl: 'https://p16/c.jpg' }, hashtags: [{ name: 'budget' }] });
  ap.state.tiktok.search['couples budget'] = [vid('splitwise.duo', 20000, 1, 5000), vid('tinyfollower', 50, 1, 100)];
  ap.state.tiktok.hashtag['budgeting'] = [vid('cashcouple', 8000, 1, 4000), vid('splitwise.duo', 20000, 2, 5000)];
  ap.state.tiktok.profiles['splitwise.duo'] = [1, 2, 3, 4, 5, 6].map((i) => vid('splitwise.duo', 20000, i, i === 3 ? 90000 : 5000 + i * 100));
  ap.state.tiktok.profiles['cashcouple'] = [1, 2, 3, 4, 5].map((i) => vid('cashcouple', 8000, i, 3000 + i * 50));

  let r = await api('POST', '/competitors/niches', { name: 'couples budget', platform: 'tiktok', hashtags: ['budgeting'], target_count: 5, min_followers: 1000 });
  assert.equal(r.statusCode, 200, r.body);
  const nicheId = r.json().id;
  assert.equal(r.json().platform, 'tiktok');
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type LIKE 'competitors.%' AND type <> 'competitors.tick'`;
  await drainJobs();
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type LIKE 'competitors.%' AND type <> 'competitors.tick'`;
  await drainJobs();
  const runs = ap.runs.filter((x) => x.actor === 'clockworks~tiktok-scraper');
  assert.ok(runs.some((x) => x.input.searchQueries?.[0] === 'couples budget'));
  assert.ok(runs.some((x) => x.input.hashtags?.[0] === 'budgeting'));
  r = await api('GET', `/competitors/niches/${nicheId}/competitors`);
  const names = r.json().map((c: any) => c.username).sort();
  assert.deepEqual(names, ['cashcouple', 'splitwise.duo'], 'tiny account filtered out by min followers');
  const scan = runs.find((x) => x.input.profiles);
  assert.ok(scan, 'profiles scanned');
  r = await api('GET', `/competitors/posts?niche_id=${nicheId}&outliers=true`);
  assert.equal(r.statusCode, 200, r.body);
  const out = r.json();
  const list = Array.isArray(out) ? out : out.posts ?? out.items;
  assert.ok(list.length >= 1, JSON.stringify(out).slice(0, 300));
  assert.equal(list[0].view_count, 90000);
  assert.match(list[0].permalink, /tiktok\.com\/@splitwise\.duo\/video\/3/);

  // a TikTok niche can't be switched to Instagram; adding a TikTok profile link works
  r = await api('PATCH', `/competitors/niches/${nicheId}`, { platform: 'instagram' });
  assert.equal(r.statusCode, 400);
  r = await api('POST', `/competitors/niches/${nicheId}/competitors`, { usernames: ['https://www.tiktok.com/@new.page?lang=en'] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().added, ['new.page']);
});
