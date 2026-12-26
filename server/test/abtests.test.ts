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
  await import('../src/services/abtests.js');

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

test('stats helpers', async () => {
  const ab = await import('../src/services/abtests.js');
  assert.ok(Math.abs(ab.normCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(ab.normCdf(1.96) - 0.975) < 1e-3);
  assert.ok(Math.abs(ab.normCdf(-1.96) - 0.025) < 1e-3);
  // 30/100 vs 15/100 clicks: clearly better
  assert.ok(ab.rateConfidence(30, 100, 15, 100) > 0.99);
  // 11/100 vs 10/100: a coin toss
  const close = ab.rateConfidence(11, 100, 10, 100);
  assert.ok(close > 0.5 && close < 0.7, String(close));
  assert.equal(ab.rateConfidence(0, 100, 0, 100), 0.5);
  assert.equal(ab.rateConfidence(5, 0, 1, 10), 0.5);
  assert.ok(ab.meanConfidence(2, 1, 100, 1, 1, 100) > 0.99);
});

let autoId = '';
let testId = '';
const versionOf = new Map<string, 'A' | 'B'>();

test('DM keyword automation: versions are checked, people are split and keep their version, link buttons are counted', async () => {
  let r = await api('POST', '/automations', {
    name: 'Guide DM', trigger_type: 'dm_keyword', account_id: accountId,
    config: { keywords: ['guide'], match: 'contains', message: { text: 'Version A text', buttons: [{ id: 'l1', title: 'Get guide', type: 'url', url: 'https://example.com/guide?src=a' }] } },
  });
  assert.equal(r.statusCode, 200, r.body);
  autoId = r.json().id;

  // Validation
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}] });
  assert.equal(r.statusCode, 400, 'needs two versions');
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}, {}] });
  assert.equal(r.statusCode, 400, 'versions must differ');
  assert.match(r.json().error, /same/);
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}, { message: { text: 'x', buttons: [{ id: 'p', title: 'Tap', type: 'postback' }] } }] });
  assert.equal(r.statusCode, 400, 'no postback buttons in inline versions');
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}, { public_replies: ['hi'] }] });
  assert.equal(r.statusCode, 400, 'public replies only on comment automations');
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{ weight: 0 }, { weight: 0, message: { text: 'b' } }] });
  assert.equal(r.statusCode, 400, 'some share above 0');
  r = await api('POST', '/ab-tests', { automation_id: autoId, flow_id: '00000000-0000-0000-0000-000000000000', variants: [{}, { message: { text: 'b' } }] });
  assert.equal(r.statusCode, 400, 'automation or flow, not both');

  r = await api('POST', '/ab-tests', {
    automation_id: autoId, goal: 'clicks', min_sends: 10,
    variants: [{ name: 'Long' }, { name: 'Short', message: { text: 'Version B text', buttons: [{ id: 'l1', title: 'Grab it', type: 'url', url: 'https://example.com/guide?src=b' }] } }],
  });
  assert.equal(r.statusCode, 200, r.body);
  testId = r.json().id;
  assert.equal(r.json().status, 'running');
  assert.equal(r.json().name, 'Guide DM: A/B test');
  assert.deepEqual(r.json().variants.map((v: any) => [v.key, v.name, v.same_as_automation]), [['A', 'Long', true], ['B', 'Short', false]]);
  assert.equal(r.json().results.verdict.state, 'no_data');

  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}, { message: { text: 'c' } }] });
  assert.equal(r.statusCode, 409, 'one open test per automation');

  r = await api('GET', '/automations');
  assert.equal(r.json().find((a: any) => a.id === autoId).ab_test.id, testId, 'automation list shows its running test');

  // 40 people ask for the guide
  mock.reset();
  for (let i = 0; i < 40; i++) await dm(`7${String(i).padStart(3, '0')}`, 'send me the guide');
  await drainJobs();
  const texts = sends().map(textOf);
  assert.equal(texts.length, 40);
  for (let i = 0; i < 40; i++) {
    const id = `7${String(i).padStart(3, '0')}`;
    const s = sendsTo(id);
    assert.equal(s.length, 1);
    const t = textOf(s[0]);
    assert.ok(t === 'Version A text' || t === 'Version B text', t);
    versionOf.set(id, t === 'Version A text' ? 'A' : 'B');
    assert.match(buttonUrl(s[0])!, /^https:\/\/igauto\.test\/go\/[A-Za-z0-9]{12}$/, 'link button goes through the counter');
  }
  const nA = [...versionOf.values()].filter((v) => v === 'A').length;
  assert.ok(nA > 5 && nA < 35, `split roughly evenly (A=${nA})`);

  // Asking again: same version
  mock.reset();
  const someB = [...versionOf.entries()].find(([, v]) => v === 'B')![0];
  const someA = [...versionOf.entries()].find(([, v]) => v === 'A')![0];
  await dm(someB, 'guide again please');
  await dm(someA, 'guide again please');
  await drainJobs();
  assert.equal(textOf(sendsTo(someB)[0]), 'Version B text');
  assert.equal(textOf(sendsTo(someA)[0]), 'Version A text');
  r = await api('GET', `/ab-tests/${testId}`);
  assert.equal(r.json().results.variants.reduce((s: number, v: any) => s + v.reached, 0), 40, 'each person counted once');
});

test('link taps: counted once per person, robots and HEAD requests ignored, unknown codes 404', async () => {
  const [l] = await sql`SELECT l.code, l.url FROM ab_links l JOIN ab_assignments s ON s.id = ANY(l.assignment_ids) JOIN ab_variants v ON v.id = s.variant_id WHERE v.key = 'B' LIMIT 1`;
  let r = await app.inject({ method: 'GET', url: `/go/${l.code}`, headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Instagram' } });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, 'https://example.com/guide?src=b');
  assert.equal(r.headers['cache-control'], 'no-store');
  r = await app.inject({ method: 'GET', url: `/go/${l.code}`, headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Instagram' } });
  assert.equal(r.statusCode, 302);
  r = await app.inject({ method: 'GET', url: `/go/${l.code}`, headers: { 'user-agent': 'facebookexternalhit/1.1' } });
  assert.equal(r.statusCode, 302, 'robots are forwarded too');
  r = await app.inject({ method: 'HEAD', url: `/go/${l.code}`, headers: { 'user-agent': 'Mozilla/5.0' } });
  const [after1] = await sql`SELECT clicks FROM ab_links WHERE code = ${l.code}`;
  assert.equal(after1.clicks, 2, 'only the two real taps count');
  r = await app.inject({ method: 'GET', url: '/go/doesnotexist99' });
  assert.equal(r.statusCode, 404);
  r = await app.inject({ method: 'GET', url: '/go/../../etc' });
  assert.notEqual(r.statusCode, 302);

  r = await api('GET', `/ab-tests/${testId}`);
  const b = r.json().results.variants.find((v: any) => v.key === 'B');
  assert.equal(b.clicked, 1, 'one person clicked');
  assert.equal(b.clicks, 2, 'two taps in total');
});

test('replies within 24 hours count for the version; results and verdict', async () => {
  const someA = [...versionOf.entries()].filter(([, v]) => v === 'A').map(([k]) => k);
  mock.reset();
  await dm(someA[0]!, 'thanks!');
  await drainJobs();
  let r = await api('GET', `/ab-tests/${testId}`);
  const a = r.json().results.variants.find((v: any) => v.key === 'A');
  assert.equal(a.replied, 1);
  // Old messages do not count
  await sql`UPDATE ab_assignments SET last_sent_at = now() - interval '30 hours' WHERE contact_id = (SELECT id FROM contacts WHERE igsid = ${someA[1]!})`;
  await dm(someA[1]!, 'hello again');
  await drainJobs();
  r = await api('GET', `/ab-tests/${testId}`);
  assert.equal(r.json().results.variants.find((v: any) => v.key === 'A').replied, 1);

  // Every B person taps the link, nobody in A does: B should lead and win once enough people are in
  const codes = await sql`
    SELECT DISTINCT ON (s.id) l.code FROM ab_links l JOIN ab_assignments s ON s.id = ANY(l.assignment_ids) JOIN ab_variants v ON v.id = s.variant_id
    WHERE v.key = 'B' AND s.test_id = ${testId}`;
  for (const c of codes) await app.inject({ method: 'GET', url: `/go/${c.code}`, headers: { 'user-agent': 'Mozilla/5.0' } });
  r = await api('GET', `/ab-tests/${testId}`);
  const res = r.json().results;
  const B = res.variants.find((v: any) => v.key === 'B');
  assert.equal(B.click_rate, 1);
  assert.equal(B.is_leader, true);
  assert.equal(res.verdict.leader_key, 'B');
  assert.equal(res.verdict.state, 'winner', res.verdict.summary);
  assert.match(res.verdict.summary, /^B \(Short\) wins on link clicks/);
  assert.ok(res.verdict.confidence > 0.99);
  r = await api('GET', '/ab-tests');
  assert.equal(r.json()[0].verdict.state, 'winner');

  // A higher bar keeps it collecting
  r = await api('PATCH', `/ab-tests/${testId}`, { min_sends: 500 });
  assert.equal(r.json().results.verdict.state, 'collecting');
  assert.ok(r.json().results.verdict.needed > 400);
  r = await api('PATCH', `/ab-tests/${testId}`, { min_sends: 10, confidence: 0.5 });
  assert.equal(r.statusCode, 400, 'confidence is 0.9, 0.95 or 0.99');
  r = await api('PATCH', `/ab-tests/${testId}`, { min_sends: 10 });
  assert.equal(r.json().results.verdict.state, 'winner');
});

test('version content cannot change once people got it; shares and names can', async () => {
  const t = (await api('GET', `/ab-tests/${testId}`)).json();
  const B = t.variants.find((v: any) => v.key === 'B');
  let r = await api('PATCH', `/ab-tests/${testId}`, { variants: [{ id: B.id, message: { text: 'Changed' } }] });
  assert.equal(r.statusCode, 409);
  r = await api('PATCH', `/ab-tests/${testId}`, { variants: [{ id: B.id, name: 'Short text', weight: 70 }] });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().variants.find((v: any) => v.key === 'B').weight, 70);
  assert.equal(r.json().variants.find((v: any) => v.key === 'B').name, 'Short text');
});

test('auto apply: the winner is copied into the automation, the test ends and stops counting', async () => {
  let r = await api('PATCH', `/ab-tests/${testId}`, { auto_apply: true });
  assert.equal(r.statusCode, 200);
  const ab = await import('../src/services/abtests.js');
  await ab.evaluateTests();
  await drainJobs();
  r = await api('GET', `/ab-tests/${testId}`);
  assert.equal(r.json().status, 'completed');
  assert.ok(r.json().winner_found_at);
  assert.equal(r.json().winner_variant_id, r.json().variants.find((v: any) => v.key === 'B').id);
  assert.match(r.json().end_reason, /Version B won on link clicks .* applied automatically/);
  assert.equal(r.json().results.verdict.state, 'ended');
  const events = await sql`SELECT type FROM events WHERE type LIKE 'ab_test.%' ORDER BY id`;
  assert.deepEqual(events.map((e: any) => e.type), ['ab_test.winner_found', 'ab_test.completed']);
  const auto = (await api('GET', `/automations/${autoId}`)).json();
  assert.equal(auto.config.message.text, 'Version B text');
  assert.equal(auto.config.keywords[0], 'guide', 'the rest of the automation is unchanged');

  // New people now get B, with the real link (no test running)
  mock.reset();
  await dm('7999', 'guide');
  await drainJobs();
  assert.equal(textOf(sendsTo('7999')[0]), 'Version B text');
  assert.equal(buttonUrl(sendsTo('7999')[0]), 'https://example.com/guide?src=b');

  // Old tracked links still forward but no longer count
  const [l] = await sql`SELECT code, clicks FROM ab_links LIMIT 1`;
  r = await app.inject({ method: 'GET', url: `/go/${l.code}`, headers: { 'user-agent': 'Mozilla/5.0' } });
  assert.equal(r.statusCode, 302);
  const [l2] = await sql`SELECT clicks FROM ab_links WHERE code = ${l.code}`;
  assert.equal(l2.clicks, l.clicks);
  r = await api('PATCH', `/ab-tests/${testId}`, { min_sends: 50 });
  assert.equal(r.statusCode, 409, 'ended tests cannot change');
  r = await api('POST', `/ab-tests/${testId}/pause`);
  assert.equal(r.statusCode, 409);
  // a new test can start on the same automation
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}, { message: { text: 'Version C text' } }], paused: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().status, 'paused');
  mock.reset();
  await dm('7998', 'guide');
  await drainJobs();
  assert.equal(textOf(sendsTo('7998')[0]), 'Version B text', 'paused tests send the automation\'s own version');
  r = await api('DELETE', `/ab-tests/${r.json().id}`);
  assert.equal(r.statusCode, 200);
});

let flowX = '';
let flowY = '';
test('comment automation: public reply and flow versions; button taps count as replies; links inside flows are counted', async () => {
  const graph = (label: string) => ({
    nodes: [
      { id: 'start', type: 'start', data: {} },
      { id: 'm1', type: 'message', data: { text: `${label}: tap below`, buttons: [{ id: 'b1', title: 'Send it', type: 'postback' }] } },
      { id: 'm2', type: 'message', data: { text: `${label}: here it is`, buttons: [{ id: 'l1', title: 'Open', type: 'url', url: `https://example.com/${label}` }] } },
    ],
    edges: [{ source: 'start', sourceHandle: 'next', target: 'm1' }, { source: 'm1', sourceHandle: 'btn:b1', target: 'm2' }],
  });
  flowX = (await api('POST', '/flows', { name: 'Flow X', graph: graph('X') })).json().id;
  flowY = (await api('POST', '/flows', { name: 'Flow Y', graph: graph('Y') })).json().id;
  let r = await api('POST', '/automations', {
    name: 'Comment LINK', trigger_type: 'comment', account_id: accountId, flow_id: flowX,
    config: { keywords: ['link'], match: 'contains', public_reply_enabled: true, public_replies: ['Reply A'] },
  });
  assert.equal(r.statusCode, 200, r.body);
  const auto = r.json().id;
  r = await api('POST', '/ab-tests', { automation_id: auto, goal: 'replies', min_sends: 10, variants: [{}, { flow_id: flowY, public_replies: ['Reply B {{username}}'] }] });
  assert.equal(r.statusCode, 200, r.body);
  const tid = r.json().id;
  assert.equal(r.json().variants[1].flow_name, 'Flow Y');

  mock.reset();
  const people: string[] = [];
  for (let i = 0; i < 16; i++) {
    const id = `8${String(i).padStart(3, '0')}`;
    people.push(id);
    await comment(id, `c_${id}`, 'LINK please');
  }
  await drainJobs();
  let sawA = false;
  let sawB = false;
  for (const id of people) {
    const pub = mock.calls.find((c) => c.path === `/c_${id}/replies`)!;
    const dmCall = sends().find((c) => c.body.recipient?.comment_id === `c_${id}`)!;
    assert.ok(pub && dmCall, `public reply and DM for ${id}`);
    if (pub.query.message === 'Reply A') {
      sawA = true;
      assert.equal(textOf(dmCall), 'X: tap below', 'public reply and DM of the same version');
    } else {
      sawB = true;
      assert.equal(pub.query.message, `Reply B fan${id}`);
      assert.equal(textOf(dmCall), 'Y: tap below');
    }
  }
  assert.ok(sawA && sawB);

  // A person taps the button: counts as a reply; the link of the next message is counted
  const tapper = people[0]!;
  const dmCall = sends().find((c) => c.body.recipient?.comment_id === `c_${tapper}`)!;
  const payload = dmCall.body.message.attachment.payload.buttons[0].payload;
  mock.reset();
  await tap(tapper, 'Send it', payload);
  await drainJobs();
  const next = sendsTo(tapper)[0]!;
  assert.match(textOf(next), /: here it is$/);
  const url = buttonUrl(next)!;
  assert.match(url, /^https:\/\/igauto\.test\/go\//);
  const code = url.split('/go/')[1];
  r = await app.inject({ method: 'GET', url: `/go/${code}`, headers: { 'user-agent': 'Mozilla/5.0' } });
  assert.match(r.headers.location, /^https:\/\/example\.com\/[XY]$/);
  r = await api('GET', `/ab-tests/${tid}`);
  const res = r.json().results.variants;
  assert.equal(res.reduce((s: number, v: any) => s + v.reached, 0), 16);
  assert.equal(res.reduce((s: number, v: any) => s + v.replied, 0), 1);
  assert.equal(res.reduce((s: number, v: any) => s + v.clicked, 0), 1);

  // Apply the flow version by hand: the automation now starts that flow and posts that reply
  const B = r.json().variants.find((v: any) => v.key === 'B');
  r = await api('POST', `/ab-tests/${tid}/end`, { variant_id: B.id });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().end_reason, 'Version B applied');
  const a = (await api('GET', `/automations/${auto}`)).json();
  assert.equal(a.flow_id, flowY);
  assert.deepEqual(a.config.public_replies, ['Reply B {{username}}']);
  await api('PATCH', `/automations/${auto}`, { active: false });
});

test('sales: paid orders within 7 days are credited to the version; refunds drop out; revenue goal', async () => {
  let r = await api('POST', '/products', { name: 'Planner', price_text: '$9', checkout_url: 'https://buy.stripe.com/test_abc' });
  assert.equal(r.statusCode, 200, r.body);
  const productId = r.json().id;
  const graph = (label: string) => ({
    nodes: [
      { id: 'start', type: 'start', data: {} },
      { id: 'co', type: 'checkout', data: { product_id: productId, text: `${label} offer` } },
    ],
    edges: [{ source: 'start', sourceHandle: 'next', target: 'co' }],
  });
  const f1 = (await api('POST', '/flows', { name: 'Offer 1', graph: graph('First') })).json().id;
  const f2 = (await api('POST', '/flows', { name: 'Offer 2', graph: graph('Second') })).json().id;
  r = await api('POST', '/automations', { name: 'Buy', trigger_type: 'dm_keyword', account_id: accountId, flow_id: f1, config: { keywords: ['buy'], match: 'contains' } });
  const auto = r.json().id;
  r = await api('POST', '/ab-tests', { automation_id: auto, goal: 'revenue', min_sends: 10, variants: [{}, { flow_id: f2 }] });
  assert.equal(r.statusCode, 200, r.body);
  const tid = r.json().id;
  mock.reset();
  const ver = new Map<string, string>();
  for (let i = 0; i < 12; i++) {
    const id = `9${String(i).padStart(3, '0')}`;
    await dm(id, 'I want to buy');
    await drainJobs();
    const call = sendsTo(id)[0]!;
    ver.set(id, textOf(call).startsWith('First') ? 'A' : 'B');
    // checkout button goes through the counter and forwards to the personal checkout link
    const r2 = await app.inject({ method: 'GET', url: new URL(buttonUrl(call)!).pathname, headers: { 'user-agent': 'Mozilla/5.0' } });
    assert.match(r2.headers.location, /^https:\/\/buy\.stripe\.com\/test_abc\?client_reference_id=ig/);
  }
  // Everyone in B buys for $9, one A buys for $9 but refunds, one A bought 8 days after the message (too late to count)
  const orders = await sql`SELECT o.id, c.igsid FROM orders o JOIN contacts c ON c.id = o.contact_id WHERE o.product_id = ${productId}`;
  assert.equal(orders.length, 12);
  const As = orders.filter((o: any) => ver.get(o.igsid) === 'A');
  const Bs = orders.filter((o: any) => ver.get(o.igsid) === 'B');
  assert.ok(As.length >= 2 && Bs.length >= 2, `need both versions (A=${As.length})`);
  for (const o of Bs) {
    r = await api('POST', `/orders/${o.id}/mark-paid`);
    assert.equal(r.statusCode, 200, r.body);
    await sql`UPDATE orders SET amount = 9, currency = 'USD' WHERE id = ${o.id}`;
  }
  await api('POST', `/orders/${As[0].id}/mark-paid`);
  await sql`UPDATE orders SET amount = 9, currency = 'USD', status = 'refunded' WHERE id = ${As[0].id}`;
  await sql`UPDATE ab_assignments SET last_sent_at = now() - interval '8 days' WHERE contact_id = (SELECT contact_id FROM orders WHERE id = ${As[1].id})`;
  await api('POST', `/orders/${As[1].id}/mark-paid`);
  await drainJobs();
  r = await api('GET', `/ab-tests/${tid}`);
  const res = r.json().results;
  const A = res.variants.find((v: any) => v.key === 'A');
  const B = res.variants.find((v: any) => v.key === 'B');
  assert.equal(B.buyers, Bs.length);
  assert.equal(B.revenue, 9 * Bs.length);
  assert.equal(B.revenue_per_person, 9);
  assert.equal(A.buyers, 0, 'refunded and late orders do not count');
  assert.equal(A.revenue, 0);
  assert.equal(res.currency, 'USD');
  assert.equal(res.verdict.leader_key, 'B');
  assert.equal(B.clicked, Bs.length);
  await api('PATCH', `/automations/${auto}`, { active: false });
});

test('flow split step: branches are versions, people keep their branch, applying the winner sends everyone down it', async () => {
  const graph = {
    nodes: [
      { id: 'start', type: 'start', data: {} },
      { id: 'split', type: 'randomizer', data: { branches: [{ id: 'r1', weight: 50 }, { id: 'r2', weight: 50 }] } },
      { id: 'ma', type: 'message', data: { text: 'Branch one', buttons: [{ id: 'u', title: 'Open', type: 'url', url: 'https://example.com/one' }] } },
      { id: 'mb', type: 'message', data: { text: 'Branch two', buttons: [{ id: 'u', title: 'Open', type: 'url', url: 'https://example.com/two' }] } },
    ],
    edges: [
      { source: 'start', sourceHandle: 'next', target: 'split' },
      { source: 'split', sourceHandle: 'r:r1', target: 'ma' },
      { source: 'split', sourceHandle: 'r:r2', target: 'mb' },
    ],
  };
  const fid = (await api('POST', '/flows', { name: 'Split flow', graph })).json().id;
  await api('POST', '/automations', { name: 'Split DM', trigger_type: 'dm_keyword', account_id: accountId, flow_id: fid, config: { keywords: ['split'], match: 'contains' } });
  let r = await api('POST', '/ab-tests', { flow_id: fid, node_id: 'start', goal: 'clicks', min_sends: 10 });
  assert.equal(r.statusCode, 400, 'must be a split step');
  r = await api('POST', '/ab-tests', { flow_id: fid, node_id: 'split', goal: 'clicks', min_sends: 10, variants: [{ name: 'One' }, { name: 'Two' }] });
  assert.equal(r.statusCode, 200, r.body);
  const tid = r.json().id;
  assert.equal(r.json().kind, 'flow_split');
  assert.deepEqual(r.json().variants.map((v: any) => [v.key, v.name, v.branch_id]), [['A', 'One', 'r1'], ['B', 'Two', 'r2']]);
  assert.equal(r.json().name, 'Split flow: split test');

  mock.reset();
  const branch = new Map<string, string>();
  for (let i = 0; i < 20; i++) {
    const id = `6${String(i).padStart(3, '0')}`;
    await dm(id, 'split');
  }
  await drainJobs();
  for (let i = 0; i < 20; i++) {
    const id = `6${String(i).padStart(3, '0')}`;
    const c = sendsTo(id)[0]!;
    branch.set(id, textOf(c));
    assert.match(buttonUrl(c)!, /igauto\.test\/go\//);
  }
  // sticky
  mock.reset();
  const first = [...branch.keys()][0]!;
  await dm(first, 'split again');
  await drainJobs();
  assert.equal(textOf(sendsTo(first)[0]), branch.get(first));
  r = await api('GET', `/ab-tests/${tid}`);
  assert.equal(r.json().results.variants.reduce((s: number, v: any) => s + v.reached, 0), 20);
  assert.deepEqual(r.json().branches.map((b: any) => b.id), ['r1', 'r2']);
  assert.equal(r.json().node_exists, true);

  const two = r.json().variants.find((v: any) => v.key === 'B');
  r = await api('POST', `/ab-tests/${tid}/end`, { variant_id: two.id });
  assert.equal(r.statusCode, 200, r.body);
  const f = (await api('GET', `/flows/${fid}`)).json();
  assert.deepEqual(f.graph.nodes.find((n: any) => n.id === 'split').data.branches, [{ id: 'r1', weight: 0 }, { id: 'r2', weight: 100 }]);
  mock.reset();
  await dm('6999', 'split');
  await drainJobs();
  assert.equal(textOf(sendsTo('6999')[0]), 'Branch two');
});

test('workspaces: another workspace cannot see or use these tests', async () => {
  let r = await api('POST', '/workspaces', { name: 'Client B' });
  const ws = r.json().id;
  r = await api('POST', `/workspaces/${ws}/users`, { email: 'clientb@example.com', password: 'client-password-1', name: 'Client' });
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'clientb@example.com', password: 'client-password-1' } });
  const ck = String(r.headers['set-cookie']).split(';')[0]!;
  r = await api('GET', '/ab-tests', undefined, ck);
  assert.deepEqual(r.json(), []);
  r = await api('GET', `/ab-tests/${testId}`, undefined, ck);
  assert.equal(r.statusCode, 404);
  r = await api('POST', `/ab-tests/${testId}/end`, {}, ck);
  assert.equal(r.statusCode, 404);
  r = await api('POST', '/ab-tests', { automation_id: autoId, variants: [{}, { message: { text: 'x' } }] }, ck);
  assert.equal(r.statusCode, 404);
});

test('MCP: A/B test tools', async () => {
  const list = await rpc(apiKey, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const names = list.json().result.tools.map((t: any) => t.name);
  for (const n of ['list_ab_tests', 'get_ab_test', 'create_ab_test', 'update_ab_test', 'pause_ab_test', 'end_ab_test', 'delete_ab_test']) assert.ok(names.includes(n), n);
  let r = await tool('create_ab_test', { automation_id: autoId, name: 'Agent test', goal: 'replies', min_sends: 20, versions: [{}, { name: 'Emoji', message: { text: 'Here 🎁' } }] });
  assert.equal(r.isError, false, r.text);
  const tid = r.data.id;
  assert.equal(r.data.goal, 'replies');
  r = await tool('pause_ab_test', { test_id: tid, paused: true });
  assert.equal(r.data.status, 'paused');
  r = await tool('update_ab_test', { test_id: tid, versions: [{ id: r.data.variants[1].id, weight: 30 }] });
  assert.equal(r.data.variants[1].weight, 30);
  r = await tool('list_ab_tests', {});
  assert.ok(r.data.some((t: any) => t.id === tid && t.verdict));
  r = await tool('get_ab_test', { test_id: tid });
  assert.equal(r.data.automation.id, autoId);
  r = await tool('end_ab_test', { test_id: tid });
  assert.equal(r.data.status, 'completed');
  assert.equal(r.data.end_reason, 'Ended without changing anything');
  r = await tool('delete_ab_test', { test_id: tid });
  assert.deepEqual(r.data, { ok: true });
  r = await tool('get_ab_test', { test_id: tid });
  assert.equal(r.isError, true);
});
