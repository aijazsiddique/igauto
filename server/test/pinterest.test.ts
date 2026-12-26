import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { startMockGraph, MockGraph } from './mock-graph.js';
import { startMockPinterest, MockPinterest } from './mock-pinterest.js';
import { startMockAi, MockAi } from './mock-ai.js';

let mock: MockGraph;
let pin: MockPinterest;
let mockAi: MockAi;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let apiKey = '';
let clientCookie = '';
let prodAcc = '';
let sbxAcc = '';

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
function pinCalls(method: string, path: string, sandbox?: boolean) {
  return pin.calls.filter((c) => c.method === method && c.path === path && (sandbox === undefined || c.sandbox === sandbox));
}
async function runDue() {
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type LIKE 'pinterest.%' AND type NOT LIKE '%.tick' AND type <> 'pinterest.refresh_tokens'`;
  await drainJobs();
}

before(async () => {
  mock = await startMockGraph();
  pin = await startMockPinterest();
  mockAi = await startMockAi();
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.IG_OAUTH_BASE_URL = mock.url;
  process.env.IG_API_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.FB_OAUTH_BASE_URL = mock.url + '/fb';
  process.env.PINTEREST_API_BASE_URL = pin.url;
  process.env.PINTEREST_SANDBOX_API_BASE_URL = pin.url + '/sandbox';
  process.env.PINTEREST_OAUTH_BASE_URL = pin.url;
  process.env.PUBLIC_URL = 'https://igauto.test';
  process.env.LOG_LEVEL = 'error';
  process.env.UPLOAD_DIR = '/tmp/igauto-test-uploads';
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
  await import('../src/services/pinterest.js');
  await import('../src/services/pinterestTrends.js');
  await import('../src/services/pinterestAnalytics.js');

  let r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', name: 'Aijaz' } });
  assert.equal(r.statusCode, 200, r.body);
  cookie = String(r.headers['set-cookie']).split(';')[0]!;
  apiKey = (await api('POST', '/api-keys', { name: 'agent' })).json().key;
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
  await pin?.close();
  await mockAi?.close();
});

test('Pinterest app settings: owner saves app ID and secret; redirect URI, privacy and terms pages are ready for Pinterest review', async () => {
  let r = await api('GET', '/settings/pinterest-app');
  assert.equal(r.json().configured, false);
  assert.equal(r.json().redirect_uri, 'https://igauto.test/oauth/pinterest/callback');
  r = await app.inject({ method: 'GET', url: '/oauth/pinterest/start', headers: { cookie } });
  assert.match(r.headers.location, /\/pinterest\?tab=accounts&error=/, 'no app yet: back to the Pinterest page with a message');
  r = await api('PUT', '/settings/pinterest-app', { app_id: 'abc', app_secret: pin.state.appSecret });
  assert.equal(r.statusCode, 400);
  r = await api('PUT', '/settings/pinterest-app', { app_id: pin.state.appId });
  assert.equal(r.statusCode, 400, 'secret needed the first time');
  r = await api('PUT', '/settings/pinterest-app', { app_id: pin.state.appId, app_secret: pin.state.appSecret });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('GET', '/settings/pinterest-app');
  assert.equal(r.json().configured, true);
  assert.equal(r.json().app_id, pin.state.appId);
  assert.ok(!JSON.stringify(r.json()).includes(pin.state.appSecret), 'secret is never returned');
  const [row] = await sql`SELECT value FROM settings WHERE key = 'pinterest_app'`;
  assert.ok(!JSON.stringify(row.value).includes(pin.state.appSecret), 'secret stored encrypted');

  r = await app.inject({ method: 'GET', url: '/privacy' });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Pinterest/);
  r = await app.inject({ method: 'GET', url: '/terms' });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Terms of use/);
});

test('OAuth: production and sandbox logins connect the account to the workspace and load its boards', async () => {
  let r = await app.inject({ method: 'GET', url: '/oauth/pinterest/start', headers: { cookie } });
  assert.equal(r.statusCode, 302);
  const auth = new URL(r.headers.location);
  assert.equal(auth.origin + auth.pathname, `${pin.url}/oauth/`);
  assert.equal(auth.searchParams.get('client_id'), pin.state.appId);
  assert.equal(auth.searchParams.get('response_type'), 'code');
  assert.match(auth.searchParams.get('scope')!, /pins:write/);
  assert.match(auth.searchParams.get('scope')!, /user_accounts:read/);
  // Pinterest sends the browser back with a code
  const back = await fetch(auth.toString(), { redirect: 'manual' });
  const cb = new URL(back.headers.get('location')!);
  // a state for Instagram cannot be used here
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=pin-code-123&state=${cb.searchParams.get('state')}`, headers: { cookie } });
  assert.match(r.headers.location, /expired/);
  r = await app.inject({ method: 'GET', url: cb.pathname + cb.search, headers: { cookie } });
  assert.match(r.headers.location, /\/pinterest\?tab=accounts&connected=moneydatesclub&env=production/);
  const tokenCall = pinCalls('POST', '/v5/oauth/token', false).at(-1)!;
  assert.equal(tokenCall.body.grant_type, 'authorization_code');
  assert.equal(tokenCall.body.redirect_uri, 'https://igauto.test/oauth/pinterest/callback');

  // the same state cannot be used twice
  r = await app.inject({ method: 'GET', url: cb.pathname + cb.search, headers: { cookie } });
  assert.match(r.headers.location, /expired/);

  // sandbox login: token exchanged on the sandbox host
  r = await app.inject({ method: 'GET', url: '/oauth/pinterest/start?env=sandbox', headers: { cookie } });
  const back2 = await fetch(r.headers.location, { redirect: 'manual' });
  const cb2 = new URL(back2.headers.get('location')!);
  r = await app.inject({ method: 'GET', url: cb2.pathname + cb2.search, headers: { cookie } });
  assert.match(r.headers.location, /env=sandbox/);
  assert.equal(pinCalls('POST', '/v5/oauth/token', true).length, 1);

  r = await api('GET', '/pinterest/accounts');
  const list = r.json();
  assert.equal(list.length, 2);
  prodAcc = list.find((a: any) => a.env === 'production').id;
  sbxAcc = list.find((a: any) => a.env === 'sandbox').id;
  assert.ok(!JSON.stringify(list).includes('access'), 'tokens are not returned');
  const [stored] = await sql`SELECT access_token_enc, refresh_token_enc, token_expires_at FROM pinterest_accounts WHERE id = ${prodAcc}`;
  assert.ok(!stored.access_token_enc.includes('prod-access'), 'token stored encrypted');
  assert.ok(stored.refresh_token_enc);
  assert.ok(new Date(stored.token_expires_at).getTime() > Date.now() + 29 * 86400_000);

  r = await api('GET', `/pinterest/accounts/${prodAcc}/boards`);
  assert.deepEqual(r.json().map((b: any) => b.name), ['Budget templates', 'Couples budgeting']);
  r = await api('GET', `/pinterest/accounts/${sbxAcc}/boards`);
  assert.equal(r.json().length, 0);
});

test('sandbox token pasted from the app page connects too (and replaces the OAuth one for the same user)', async () => {
  let r = await api('POST', '/pinterest/accounts/sandbox-token', { token: 'nope' });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/pinterest/accounts/sandbox-token', { token: 'sandbox-wrong-token-0123456789' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /did not accept/);
  r = await api('POST', '/pinterest/accounts/sandbox-token', { token: 'sandbox-paste-token-0123456789' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().id, sbxAcc, 'same Pinterest user + env = same row');
  assert.equal(r.json().can_refresh, true, 'keeps the refresh token it had');
});

test('boards: create on Pinterest; Pin scheduler publishes images now, keeps future Pins, moves and cancels them', async () => {
  let r = await api('POST', `/pinterest/accounts/${sbxAcc}/boards`, { name: 'Test board', description: 'sandbox' });
  assert.equal(r.statusCode, 200, r.body);
  const sbxBoard = r.json().board_id;

  // validation
  r = await api('POST', '/pinterest/pins', { account_id: sbxAcc, board: sbxBoard, media_type: 'carousel', media_urls: ['https://cdn.example.com/a.jpg'] });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/pinterest/pins', { account_id: sbxAcc, board: sbxBoard, media_type: 'video', media_urls: ['https://cdn.example.com/a.mp4'] });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /sandbox does not support video/);
  r = await api('POST', '/pinterest/pins', { account_id: sbxAcc, board: 'No such board', media_type: 'image', media_urls: ['https://cdn.example.com/a.jpg'] });
  assert.equal(r.statusCode, 404);
  r = await api('POST', '/pinterest/pins', { account_id: sbxAcc, board: sbxBoard, media_type: 'image', media_urls: ['https://cdn.example.com/a.jpg'], title: 'x'.repeat(101) });
  assert.equal(r.statusCode, 400);

  // publish now (by board name), with AI label and link
  r = await api('POST', '/pinterest/pins', {
    account_id: sbxAcc, board: 'test board', media_type: 'image', media_urls: ['https://cdn.example.com/a.jpg'],
    title: 'Budget planner for couples', description: 'Plan together', link: 'https://moneydates.example/planner', alt_text: 'A planner',
    ai_disclosure: ['AI_MODIFIED'], keywords: ['budget planner'],
  });
  assert.equal(r.statusCode, 200, r.body);
  const nowPin = r.json().id;
  assert.equal(r.json().status, 'scheduled');
  await drainJobs();
  r = await api('GET', `/pinterest/pins/${nowPin}`);
  assert.equal(r.json().status, 'published', r.json().error);
  assert.match(r.json().pin_url, /^https:\/\/www\.pinterest\.com\/pin\/88000000\d\/$/);
  const created = pinCalls('POST', '/v5/pins', true).at(-1)!;
  assert.deepEqual(created.body.media_source, { source_type: 'image_url', url: 'https://cdn.example.com/a.jpg' });
  assert.equal(created.body.board_id, sbxBoard);
  assert.deepEqual(created.body.ai_disclosures, { values: ['AI_MODIFIED'] });
  assert.equal(created.body.link, 'https://moneydates.example/planner');

  // carousel scheduled tomorrow
  const later = new Date(Date.now() + 86400_000).toISOString();
  r = await api('POST', '/pinterest/pins', { account_id: sbxAcc, board: sbxBoard, media_type: 'carousel', media_urls: ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpg', 'https://cdn.example.com/3.jpg'], title: 'Three steps', scheduled_at: later });
  const carousel = r.json().id;
  await drainJobs();
  assert.equal((await api('GET', `/pinterest/pins/${carousel}`)).json().status, 'scheduled');
  // moved to now: the waiting job moves with it
  r = await api('PATCH', `/pinterest/pins/${carousel}`, { scheduled_at: new Date(Date.now() - 1000).toISOString(), title: 'Three easy steps' });
  assert.equal(r.statusCode, 200, r.body);
  const [job] = await sql`SELECT count(*)::int AS n FROM jobs WHERE dedupe_key = ${'pin:' + carousel} AND status = 'pending' AND run_at <= now()`;
  assert.equal(job.n, 1);
  await drainJobs();
  r = await api('GET', `/pinterest/pins/${carousel}`);
  assert.equal(r.json().status, 'published');
  const cc = pinCalls('POST', '/v5/pins', true).at(-1)!;
  assert.equal(cc.body.media_source.source_type, 'multiple_image_urls');
  assert.equal(cc.body.media_source.items.length, 3);
  assert.equal(cc.body.title, 'Three easy steps');
  r = await api('PATCH', `/pinterest/pins/${carousel}`, { title: 'again' });
  assert.equal(r.statusCode, 409, 'published Pins cannot be edited');

  // draft, then cancel
  r = await api('POST', '/pinterest/pins', { account_id: sbxAcc, board: sbxBoard, media_type: 'image', media_urls: ['https://cdn.example.com/d.jpg'], draft: true });
  const draft = r.json().id;
  assert.equal(r.json().status, 'draft');
  await drainJobs();
  assert.equal((await api('GET', `/pinterest/pins/${draft}`)).json().status, 'draft');
  r = await api('POST', `/pinterest/pins/${draft}/cancel`);
  assert.equal(r.json().status, 'cancelled');

  // calendar groups by local day
  const month = new Date().toISOString().slice(0, 7);
  r = await api('GET', `/pinterest/calendar?month=${month}&tz=Asia/Qatar`);
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().pins.length >= 2);
  assert.ok(r.json().pins.every((p: any) => /^\d{4}-\d{2}-\d{2}$/.test(p.day)));
  r = await api('GET', '/pinterest/calendar?month=2026-1');
  assert.equal(r.statusCode, 400);

  // delete on Pinterest too
  const pinterestId = (await api('GET', `/pinterest/pins/${nowPin}`)).json().pinterest_pin_id;
  r = await api('DELETE', `/pinterest/pins/${nowPin}?on_pinterest=true`);
  assert.equal(r.statusCode, 200);
  assert.equal(pinCalls('DELETE', `/v5/pins/${pinterestId}`, true).length, 1);
});

test('Trial access: production Pins fail once with a clear message (no retries); video Pins upload, wait for processing, then publish', async () => {
  pin.state.trial = true;
  let r = await api('POST', '/pinterest/pins', { account_id: prodAcc, board: 'Couples budgeting', media_type: 'image', media_urls: ['https://cdn.example.com/p.jpg'], title: 'Trial test' });
  const p1 = r.json().id;
  await drainJobs();
  r = await api('GET', `/pinterest/pins/${p1}`);
  assert.equal(r.json().status, 'failed');
  assert.match(r.json().error, /Trial access/);
  assert.match(r.json().error, /sandbox mode/);
  const [j] = await sql`SELECT status FROM jobs WHERE dedupe_key = ${'pin:' + p1}`;
  assert.equal(j.status, 'done', 'not retried');
  r = await api('POST', `/pinterest/accounts/${prodAcc}/boards`, { name: 'Nope' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Trial access/);
  pin.state.trial = false;
  r = await api('POST', `/pinterest/pins/${p1}/retry`);
  assert.equal(r.statusCode, 200);
  await drainJobs();
  assert.equal((await api('GET', `/pinterest/pins/${p1}`)).json().status, 'published');

  // video: igauto upload read from disk and sent to the upload URL
  await fs.mkdir('/tmp/igauto-test-uploads', { recursive: true });
  await fs.writeFile('/tmp/igauto-test-uploads/test-video.mp4', Buffer.alloc(4096, 7));
  r = await api('POST', '/pinterest/pins', { account_id: prodAcc, board: '700000001', media_type: 'video', media_urls: ['https://igauto.test/media/test-video.mp4'], title: 'Video pin', cover_image_url: 'https://cdn.example.com/cover.jpg' });
  const vid = r.json().id;
  await drainJobs();
  r = await api('GET', `/pinterest/pins/${vid}`);
  assert.equal(r.json().status, 'scheduled', 'waiting for Pinterest to process the video');
  assert.ok(r.json().media_upload_id);
  const up = pin.calls.filter((c) => c.path === '/s3upload').at(-1)!;
  assert.ok(up.bytes > 4096, 'file sent');
  await runDue();
  r = await api('GET', `/pinterest/pins/${vid}`);
  assert.equal(r.json().status, 'published', r.json().error);
  const vc = pinCalls('POST', '/v5/pins', false).at(-1)!;
  assert.equal(vc.body.media_source.source_type, 'video_id');
  assert.equal(vc.body.media_source.cover_image_url, 'https://cdn.example.com/cover.jpg');
  assert.equal(pinCalls('POST', '/v5/media', false).length, 1, 'uploaded once');

  // a temporary Pinterest error is retried
  pin.state.failNextPin = { status: 500, code: 1, message: 'Internal error' };
  r = await api('POST', '/pinterest/pins', { account_id: prodAcc, board: '700000002', media_type: 'image', media_urls: ['https://cdn.example.com/x.jpg'] });
  const p3 = r.json().id;
  await drainJobs();
  assert.equal((await api('GET', `/pinterest/pins/${p3}`)).json().status, 'scheduled');
  await sql`UPDATE jobs SET run_at = now() WHERE dedupe_key = ${'pin:' + p3} AND status = 'pending'`;
  await drainJobs();
  assert.equal((await api('GET', `/pinterest/pins/${p3}`)).json().status, 'published');
});

test('trend research: filters sent to Pinterest, keywords normalized, results cached for 30 minutes', async () => {
  let r = await api('GET', '/pinterest/trends/options');
  assert.ok(r.json().regions.includes('AE+KW+QA+OM+BH+EG+IQ+DZ'));
  r = await api('POST', '/pinterest/trends/search', { account_id: prodAcc, region: 'US', trend_type: 'growing', interests: ['finance', 'home_decor'], ages: ['25-34'], limit: 3 });
  assert.equal(r.statusCode, 200, r.body);
  const res = r.json();
  assert.equal(res.keywords.length, 3);
  assert.deepEqual(res.keywords.map((k: any) => k.rank), [1, 2, 3]);
  assert.equal(res.keywords[0].keyword, 'budget planner');
  assert.equal(typeof res.keywords[0].pct_growth_wow, 'number');
  assert.equal(res.keywords[0].time_series.length, 52);
  assert.ok(res.keywords[0].time_series[0].date < res.keywords[0].time_series[51].date);
  const call = pin.calls.filter((c) => c.path === '/v5/trends/keywords/US/top/growing').at(-1)!;
  assert.deepEqual(call.query.getAll('interests'), ['finance', 'home_decor']);
  assert.equal(call.query.get('limit'), '3');
  const n = pin.calls.length;
  r = await api('POST', '/pinterest/trends/search', { account_id: prodAcc, region: 'US', trend_type: 'growing', interests: ['home_decor', 'finance'], ages: ['25-34'], limit: 3 });
  assert.equal(pin.calls.length, n, 'served from cache');
  r = await api('POST', '/pinterest/trends/search', { account_id: prodAcc, region: 'XX' });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/pinterest/trends/featured', { account_id: prodAcc, region: 'US', interest: 'ALL' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json()[0].topics[0].title, 'Cosy budget nights');
  assert.deepEqual(r.json()[0].topics[0].related_searches, ['budget date night', 'cheap date ideas']);

  pin.state.trendsForbidden = true;
  const trends = await import('../src/services/pinterestTrends.js');
  trends.clearTrendCache();
  r = await api('POST', '/pinterest/trends/search', { account_id: prodAcc, region: 'US', trend_type: 'monthly' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /refused the trends request/);
  pin.state.trendsForbidden = false;
});

test('keyword tracker: daily captures show new, climbing and dropped keywords with rank history', async () => {
  let r = await api('POST', '/pinterest/trends/trackers', { name: 'Budgeting US', account_id: prodAcc, region: 'US', trend_type: 'growing', interests: ['finance'], timezone: 'Asia/Qatar', capture_hour: 7 });
  assert.equal(r.statusCode, 200, r.body);
  const tracker = r.json();
  assert.ok(new Date(tracker.next_run_at).getTime() > Date.now());
  r = await api('POST', '/pinterest/trends/trackers', { name: 'Bad tz', timezone: 'Mars/Base' });
  assert.equal(r.statusCode, 400);
  const trends = await import('../src/services/pinterestTrends.js');
  trends.clearTrendCache();
  pin.state.trendDay = 0;
  await drainJobs(); // first capture runs right away
  r = await api('GET', `/pinterest/trends/trackers/${tracker.id}/keywords`);
  assert.equal(r.json().captures, 1);
  assert.equal(r.json().keywords.length, 5);
  assert.ok(r.json().keywords.every((k: any) => k.movement === 'first_capture'));
  assert.ok(r.json().keywords[0].demographics, 'trackers keep demographics');

  // next two days
  const day = (n: number) => new Date(Date.now() + n * 86400_000);
  pin.state.trendDay = 1;
  await trends.runTracker(tracker.id, day(1));
  pin.state.trendDay = 2;
  await trends.runTracker(tracker.id, day(2));
  r = await api('GET', `/pinterest/trends/trackers/${tracker.id}/keywords`);
  const k = r.json();
  assert.equal(k.captures, 3);
  const by = Object.fromEntries(k.keywords.map((x: any) => [x.keyword, x]));
  assert.equal(by['no spend challenge'].movement, 'up');
  assert.equal(by['no spend challenge'].rank_change, 2);
  assert.equal(by['meal plan budget'].movement, 'new');
  assert.equal(by['budget planner'].movement, 'down');
  assert.equal(by['couples budget'].days_in_list, 3);
  assert.equal(by['couples budget'].rank_history.length, 3);
  assert.deepEqual(k.dropped.map((d: any) => d.keyword), ['sinking funds']);
  r = await api('GET', `/pinterest/trends/trackers/${tracker.id}/keywords?filter=new`);
  assert.deepEqual(r.json().keywords.map((x: any) => x.keyword), ['meal plan budget']);
  r = await api('GET', `/pinterest/trends/trackers/${tracker.id}/keywords?filter=climbing`);
  assert.equal(r.json().keywords[0].keyword, 'no spend challenge');
  r = await api('GET', `/pinterest/trends/trackers/${tracker.id}/history?keyword=${encodeURIComponent('Couples Budget')}`);
  assert.equal(r.json().length, 3);
  // re-running a day replaces it
  await trends.runTracker(tracker.id, day(2));
  const [c] = await sql`SELECT count(*)::int AS n FROM pinterest_trend_snapshots WHERE tracker_id = ${tracker.id}`;
  assert.equal(c.n, 15);

  // the hourly tick captures trackers that are due
  await sql`UPDATE pinterest_trend_trackers SET next_run_at = now() - interval '1 minute' WHERE id = ${tracker.id}`;
  const due = await trends.trendsTick();
  assert.equal(due, 1);
  const [t2] = await sql`SELECT next_run_at FROM pinterest_trend_trackers WHERE id = ${tracker.id}`;
  assert.ok(new Date(t2.next_run_at).getTime() > Date.now());

  r = await api('GET', '/pinterest/trends/trackers');
  assert.equal(r.json()[0].days_captured, 3);
  r = await api('PATCH', `/pinterest/trends/trackers/${tracker.id}`, { active: false });
  assert.equal(r.json().active, false);
  assert.equal(r.json().next_run_at, null);
});

test('AI Pin writer: from a trending keyword, picks an existing board or suggests new ones, respects Pinterest limits', async () => {
  let r = await api('POST', '/pinterest/ai/write', { keywords: ['couples budget'] });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /AI provider/);
  r = await api('POST', '/ai/providers', { name: 'Test AI', kind: 'openai_compatible', base_url: `${mockAi.url}/v1`, api_key: 'sk-test', default_model: 'gpt-test' });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('POST', '/pinterest/ai/write', { account_id: prodAcc });
  assert.equal(r.statusCode, 400, 'needs something to write about');
  r = await api('POST', '/pinterest/ai/write', { account_id: prodAcc, keywords: ['couples budget'], link: 'https://moneydates.example/planner', count: 3 });
  assert.equal(r.statusCode, 200, r.body);
  const out = r.json();
  assert.equal(out.variants.length, 3);
  assert.equal(out.variants[0].board.board_id, '700000001');
  assert.equal(out.variants[0].board.is_new, false);
  assert.equal(out.variants[1].board.is_new, true);
  assert.equal(out.variants[1].board.name, 'Fair split budgeting');
  assert.equal(out.variants[2].title.length, 100, 'titles cut to 100 characters');
  assert.equal(out.variants[2].board.board_id, '700000002', 'board matched by name');
  assert.deepEqual(out.variants[2].keywords, ['savings', 'frugal living']);
  assert.deepEqual(out.board_ideas.map((b: any) => b.name), ['Fair split budgeting'], 'existing boards are not suggested again');
  assert.ok(out.keyword_stats.length === 1 && out.keyword_stats[0].keyword === 'couples budget', 'tracked trend numbers used');
  const prompt = mockAi.calls.at(-1)!.body.messages.at(-1).content;
  assert.match(prompt, /Pinterest Trends for "couples budget"/);
  assert.match(prompt, /700000001: Couples budgeting/);

  // from a Reel script
  const [ws] = await sql`SELECT id FROM workspaces WHERE is_main`;
  const [idea] = await sql`INSERT INTO content_ideas (workspace_id, status, title, hooks, script, caption) VALUES (${ws.id}, 'ready', 'The 50/50 money talk',
    ${sql.json(['Splitting 50/50 is not fair'])}, ${sql.json({ beats: [{ time: '0-3s', on_screen_text: '50/50 is not fair', voiceover: '', visual: '' }] })}, 'Split by income') RETURNING id`;
  r = await api('POST', '/pinterest/ai/write', { account_id: prodAcc, idea_id: idea.id, count: 1 });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().variants.length, 1);
  assert.match(mockAi.calls.at(-1)!.body.messages.at(-1).content, /Reel script the user already has/);
  r = await api('GET', '/pinterest/ai/scripts');
  assert.equal(r.json()[0].title, 'The 50/50 money talk');
});

test('analytics: account days, Pin stats and board totals; sandbox has none', async () => {
  let r = await api('POST', `/pinterest/accounts/${sbxAcc}/analytics/refresh`);
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /sandbox has no/);
  r = await api('POST', `/pinterest/accounts/${prodAcc}/analytics/refresh`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().days, 90);
  assert.ok(r.json().pins >= 3);
  r = await api('POST', `/pinterest/accounts/${prodAcc}/analytics/refresh`);
  assert.equal(r.statusCode, 429, 'not again within 10 minutes');
  const ac = pin.calls.filter((c) => c.path === '/v5/user_account/analytics').at(-1)!;
  assert.match(ac.query.get('metric_types')!, /IMPRESSION,ENGAGEMENT/);
  const pc = pin.calls.filter((c) => c.path === '/v5/pins/analytics').at(-1)!;
  assert.ok(pc.query.getAll('pin_ids').length >= 3);

  r = await api('GET', '/pinterest/analytics?days=7');
  assert.equal(r.statusCode, 200, r.body);
  const a = r.json();
  assert.equal(a.daily.length, 7);
  assert.ok(a.totals.impressions > 0);
  assert.equal(a.totals.saves, 21);
  assert.ok(a.totals.save_rate > 0);
  assert.ok(a.top_pins.length >= 3);
  assert.equal(a.top_pins[0].impressions, 1000);
  const board = a.boards.find((b: any) => b.board_id === '700000001');
  assert.ok(board.impressions > 0 && board.pins_with_stats >= 1, 'board totals from its Pins');
  assert.ok(a.published_from_igauto.length >= 3);
  assert.ok(a.published_from_igauto.some((p: any) => Number(p.impressions) > 0));
  assert.ok(a.last_synced_at);
  r = await api('GET', `/pinterest/pins?account_id=${prodAcc}&status=published`);
  assert.ok(r.json().some((p: any) => Number(p.impressions) > 0), 'Pins list shows their numbers');
});

test('MCP: Pinterest tools research, write, schedule and report', async () => {
  const r = await rpc(apiKey, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const names = r.json().result.tools.map((t: any) => t.name);
  for (const n of ['list_pinterest_accounts', 'list_pinterest_boards', 'create_pinterest_board', 'schedule_pin', 'list_pins', 'update_pin', 'cancel_pin', 'research_pinterest_trends', 'get_featured_pinterest_trends', 'list_trend_trackers', 'create_trend_tracker', 'get_tracked_keywords', 'capture_trends_now', 'write_pin_copy', 'get_pinterest_analytics']) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
  let t = await tool('list_pinterest_accounts', {});
  assert.equal(t.data.length, 2);
  t = await tool('research_pinterest_trends', { account: '@moneydatesclub', region: 'GB+IE', trend_type: 'seasonal', limit: 2 });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.keywords.length, 2);
  assert.equal(t.data.keywords[0].time_series, undefined, 'series left out unless asked');
  t = await tool('get_tracked_keywords', { tracker: 'budgeting us', filter: 'new' });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.keywords[0].keyword, 'meal plan budget');
  t = await tool('write_pin_copy', { account: prodAcc, keywords: ['no spend challenge'], count: 2 });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.variants.length, 2);
  t = await tool('schedule_pin', { account: sbxAcc, board: 'Agent board', create_board_if_missing: true, media_type: 'image', media_urls: ['https://cdn.example.com/m.jpg'], title: t.data.variants[0].title, scheduled_at: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.status, 'scheduled');
  assert.equal(t.data.source, 'mcp');
  assert.equal(t.data.board_name, 'Agent board');
  const pid = t.data.id;
  t = await tool('list_pins', { status: 'scheduled' });
  assert.ok(t.data.some((p: any) => p.id === pid));
  t = await tool('cancel_pin', { pin_id: pid });
  assert.equal(t.data.status, 'cancelled');
  t = await tool('get_pinterest_analytics', { days: 30 });
  assert.equal(t.isError, false, t.text);
  assert.ok(t.data.totals.impressions > 0);
  t = await tool('schedule_pin', { account: '@nobody', board: 'x', media_type: 'image', media_urls: ['https://cdn.example.com/m.jpg'] });
  assert.equal(t.isError, true);
});

test('workspaces: a client login does not see the agency Pinterest account; token refresh and disconnect', async () => {
  let r = await api('POST', '/workspaces', { name: 'Client P' });
  const ws = r.json().id;
  r = await api('POST', `/workspaces/${ws}/users`, { email: 'pclient@example.com', password: 'client-password-1', name: 'C' });
  assert.equal(r.statusCode, 200, r.body);
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'pclient@example.com', password: 'client-password-1' } });
  clientCookie = String(r.headers['set-cookie']).split(';')[0]!;
  r = await api('GET', '/pinterest/accounts', undefined, clientCookie);
  assert.deepEqual(r.json(), []);
  r = await api('GET', `/pinterest/pins/${(await sql`SELECT id FROM pinterest_pins LIMIT 1`)[0].id}`, undefined, clientCookie);
  assert.equal(r.statusCode, 404);
  r = await api('POST', `/pinterest/accounts/${prodAcc}/sync`, undefined, clientCookie);
  assert.equal(r.statusCode, 404);
  r = await api('PUT', '/settings/pinterest-app', { app_id: '123456', app_secret: 'x'.repeat(20) }, clientCookie);
  assert.equal(r.statusCode, 403);
  r = await api('GET', '/settings/pinterest-app', undefined, clientCookie);
  assert.equal(r.json().app_id, null, 'clients do not see the app id');
  // the same Pinterest user cannot be connected in a second workspace
  r = await api('POST', '/pinterest/accounts/sandbox-token', { token: 'sandbox-paste-token-0123456789' }, clientCookie);
  assert.equal(r.statusCode, 409);

  // refresh: tokens close to expiry are renewed
  await sql`UPDATE pinterest_accounts SET token_expires_at = now() + interval '1 day' WHERE id = ${prodAcc}`;
  const svc = await import('../src/services/pinterest.js');
  assert.equal(await svc.refreshPinterestAccountToken(prodAcc), true);
  const [row] = await sql`SELECT token_expires_at, status FROM pinterest_accounts WHERE id = ${prodAcc}`;
  assert.ok(new Date(row.token_expires_at).getTime() > Date.now() + 20 * 86400_000);
  const rc = pinCalls('POST', '/v5/oauth/token', false).at(-1)!;
  assert.equal(rc.body.grant_type, 'refresh_token');
  r = await api('POST', `/pinterest/accounts/${prodAcc}/sync`);
  assert.equal(r.statusCode, 200, 'new token works');
  // a token Pinterest rejects marks the account
  pin.state.tokens.clear();
  r = await api('POST', `/pinterest/accounts/${prodAcc}/sync`);
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Connect it again/);
  const [bad] = await sql`SELECT status FROM pinterest_accounts WHERE id = ${prodAcc}`;
  assert.equal(bad.status, 'token_expired');

  r = await api('PATCH', `/pinterest/accounts/${prodAcc}`, { brand_notes: 'Couples budgeting, printable templates' });
  assert.equal(r.json().brand_notes, 'Couples budgeting, printable templates');
  r = await api('DELETE', `/pinterest/accounts/${sbxAcc}`);
  assert.equal(r.statusCode, 200);
  const [left] = await sql`SELECT count(*)::int AS n FROM pinterest_pins WHERE account_id = ${sbxAcc}`;
  assert.equal(left.n, 0, 'its Pins go with it');
});
