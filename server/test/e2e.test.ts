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

async function webhook(payload: unknown, sig?: string) {
  const body = JSON.stringify(payload);
  return app.inject({ method: 'POST', url: '/webhooks/instagram', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig ?? sign(body) } });
}

function api(method: string, url: string, payload?: unknown) {
  return app.inject({ method, url: `/api/v1${url}`, payload: payload as any, headers: { cookie, 'x-requested-with': 'igauto' } });
}

function sends() {
  return mock.calls.filter((c) => c.path.endsWith('/messages') && c.method === 'POST');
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
  process.env.LOG_LEVEL = 'warn';
  process.env.UPLOAD_DIR = '/tmp/igauto-test-uploads';
  process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
  const db = await import('../src/db.js');
  sql = db.sql;
  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const { migrate } = await import('../src/migrate.js');
  await migrate();
  const { buildApp } = await import('../src/app.js');
  app = await buildApp();
  await app.ready();
  ({ drainJobs } = await import('../src/jobs.js'));
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
});

test('first-run setup, login and CSRF protection', async () => {
  let r = await app.inject({ method: 'GET', url: '/api/auth/status' });
  assert.equal(r.json().setup_required, true);
  // With SETUP_CODE set, setup needs the code from the server log
  const { config } = await import('../src/config.js');
  config.setupCode = 'test-setup-code-42';
  r = await app.inject({ method: 'GET', url: '/api/auth/status' });
  assert.equal(r.json().setup_code_required, true);
  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', setup_code: 'wrong' } });
  assert.equal(r.statusCode, 403);
  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'short', setup_code: 'test-setup-code-42' } });
  assert.equal(r.statusCode, 400);
  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', name: 'Aijaz', setup_code: 'test-setup-code-42' } });
  assert.equal(r.statusCode, 200, r.body);
  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'x@example.com', password: 'a-very-long-password', setup_code: 'test-setup-code-42' } });
  assert.equal(r.statusCode, 409);
  config.setupCode = '';
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'aijaz@example.com', password: 'wrong-password-123' } });
  assert.equal(r.statusCode, 401);
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'AIJAZ@example.com', password: 'a-very-long-password' } });
  assert.equal(r.statusCode, 200);
  const set = r.headers['set-cookie'];
  cookie = (Array.isArray(set) ? set[0] : set).split(';')[0];
  r = await app.inject({ method: 'GET', url: '/api/v1/accounts' });
  assert.equal(r.statusCode, 401);
  r = await app.inject({ method: 'PUT', url: '/api/v1/settings/meta-app', payload: { app_id: '123456789' }, headers: { cookie } });
  assert.equal(r.statusCode, 403, 'write without X-Requested-With is blocked');
});

test('meta app settings and webhook verification', async () => {
  let r = await api('PUT', '/settings/meta-app', { app_id: '1234567890123', app_secret: APP_SECRET });
  assert.equal(r.statusCode, 200, r.body);
  const token = r.json().verify_token;
  assert.ok(token.length > 10);
  r = await api('GET', '/settings');
  assert.equal(r.json().meta_app.app_id, '1234567890123');
  assert.equal(r.json().urls.webhookUrl, 'https://igauto.test/webhooks/instagram');
  assert.ok(!JSON.stringify(r.json()).includes(APP_SECRET), 'secret never returned');
  r = await app.inject({ method: 'GET', url: `/webhooks/instagram?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=CH123` });
  assert.equal(r.body, 'CH123');
  r = await app.inject({ method: 'GET', url: `/webhooks/instagram?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=CH123` });
  assert.equal(r.statusCode, 403);
  const [row] = await sql`SELECT value FROM settings WHERE key = 'meta_app'`;
  assert.ok(!JSON.stringify(row.value).includes(APP_SECRET), 'secret encrypted at rest');
});

test('Instagram login errors come back as plain messages', async () => {
  let r = await app.inject({ method: 'GET', url: '/oauth/instagram/callback?error=access_denied&error_reason=user_denied&state=x', headers: { cookie } });
  assert.match(decodeURIComponent(r.headers.location), /cancelled/);
  r = await app.inject({ method: 'GET', url: '/oauth/instagram/callback?error=invalid_request&error_description=Invalid%20platform%20app&state=x', headers: { cookie } });
  assert.match(decodeURIComponent(r.headers.location).replace(/\+/g, ' '), /Instagram did not accept the app ID/);
});

test('connect Instagram account through OAuth', async () => {
  let r = await app.inject({ method: 'GET', url: '/oauth/instagram/start', headers: { cookie } });
  assert.equal(r.statusCode, 302);
  const auth = new URL(r.headers.location);
  assert.equal(auth.searchParams.get('client_id'), '1234567890123');
  assert.ok(auth.searchParams.get('scope')!.includes('instagram_business_manage_messages'));
  const state = auth.searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=mock-code-123&state=${state}`, headers: { cookie } });
  assert.equal(r.statusCode, 302);
  assert.match(r.headers.location, /connected=demo_shop/);
  r = await api('GET', '/accounts');
  const accts = r.json();
  assert.equal(accts.length, 1);
  assert.equal(accts[0].webhook_subscribed, true);
  assert.equal(accts[0].access_token_enc, undefined, 'token not exposed');
  accountId = accts[0].id;
  assert.ok(mock.calls.some((c) => c.path.endsWith('/subscribed_apps') && c.query.subscribed_fields.includes('comments')));
  // reusing state fails
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=x&state=${state}` });
  assert.match(r.headers.location, /error=/);
});

test('api key auth works for REST', async () => {
  let r = await api('POST', '/api-keys', { name: 'agent' });
  apiKey = r.json().key;
  assert.match(apiKey, /^iga_/);
  r = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(r.statusCode, 200);
  r = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: { authorization: `Bearer iga_wrong` } });
  assert.equal(r.statusCode, 401);
});

let flowId = '';
test('comment keyword -> public reply + private reply with button -> follow gate -> link', async () => {
  mock.reset();
  const graph = {
    nodes: [
      { id: 'start', type: 'start', data: {} },
      { id: 'm1', type: 'message', data: { text: 'Hey {{first_name|friend}}! Tap below 👇', buttons: [{ id: 'b1', title: 'Send me the link', type: 'postback' }] } },
      { id: 'c1', type: 'condition', data: { match: 'all', rules: [{ field: 'is_follower', op: 'is_true' }] } },
      { id: 'm2', type: 'message', data: { text: 'Here you go: https://example.com/guide' } },
      { id: 'm3', type: 'message', data: { text: 'Please follow first 🙏', buttons: [{ id: 'b2', title: 'I followed', type: 'postback' }] } },
      { id: 'a1', type: 'action', data: { actions: [{ type: 'add_tag', tag: 'lead' }, { type: 'set_field', key: 'source', value: 'comment' }] } },
    ],
    edges: [
      { source: 'start', sourceHandle: 'next', target: 'm1' },
      { source: 'm1', sourceHandle: 'btn:b1', target: 'c1' },
      { source: 'c1', sourceHandle: 'true', target: 'm2' },
      { source: 'c1', sourceHandle: 'false', target: 'm3' },
      { source: 'm3', sourceHandle: 'btn:b2', target: 'c1' },
      { source: 'm2', sourceHandle: 'next', target: 'a1' },
    ],
  };
  let r = await api('POST', '/flows', { name: 'Lead magnet', graph });
  assert.equal(r.statusCode, 200, r.body);
  flowId = r.json().id;
  r = await api('POST', '/automations', {
    name: 'Comment LINK',
    trigger_type: 'comment',
    account_id: accountId,
    flow_id: flowId,
    config: { keywords: ['link'], match: 'contains', public_reply_enabled: true, public_replies: ['Sent you a DM {{username}} 💌'] },
  });
  assert.equal(r.statusCode, 200, r.body);

  // A non-matching comment does nothing
  await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), changes: [{ field: 'comments', value: { from: { id: '900', username: 'fan1' }, media: { id: 'media_1' }, id: 'cm_0', text: 'nice post' } }] }] });
  await drainJobs();
  assert.equal(sends().length, 0);

  // Matching comment
  r = await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), changes: [{ field: 'comments', value: { from: { id: '900', username: 'fan1' }, media: { id: 'media_1' }, id: 'cm_1', text: 'LINK please!' } }] }] });
  assert.equal(r.statusCode, 200);
  await drainJobs();
  const reply = mock.calls.find((c) => c.path === '/cm_1/replies');
  assert.ok(reply, 'public reply posted');
  assert.equal(reply!.query.message, 'Sent you a DM fan1 💌');
  const s = sends();
  assert.equal(s.length, 1);
  assert.deepEqual(s[0]!.body.recipient, { comment_id: 'cm_1' });
  const tpl = s[0]!.body.message.attachment.payload;
  assert.equal(tpl.template_type, 'button');
  assert.equal(tpl.text, 'Hey fan1! Tap below 👇', 'falls back to username before profile is known');
  const payload = tpl.buttons[0].payload;
  assert.equal(payload, `IGA|${flowId}|m1|btn:b1`);

  // Duplicate webhook delivery is ignored
  await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), changes: [{ field: 'comments', value: { from: { id: '900', username: 'fan1' }, media: { id: 'media_1' }, id: 'cm_1', text: 'LINK please!' } }] }] });
  await drainJobs();
  assert.equal(sends().length, 1);

  // Tap button: not a follower -> m3
  mock.reset();
  await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id: '900' }, recipient: { id: IG_ID }, timestamp: Date.now(), postback: { mid: 'pb1', title: 'Send me the link', payload } }] }] });
  await drainJobs();
  let out = sends();
  assert.equal(out.length, 1, JSON.stringify(mock.calls.map((c) => c.path)));
  assert.deepEqual(out[0]!.body.recipient, { id: '900' });
  assert.equal(out[0]!.body.message.attachment.payload.text, 'Please follow first 🙏');

  // Follows now, taps "I followed" -> link + tag
  mock.reset();
  mock.state.followers['900'] = true;
  await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id: '900' }, recipient: { id: IG_ID }, timestamp: Date.now(), postback: { mid: 'pb2', title: 'I followed', payload: `IGA|${flowId}|m3|btn:b2` } }] }] });
  await drainJobs();
  out = sends();
  assert.equal(out.length, 1);
  assert.equal(out[0]!.body.message.text, 'Here you go: https://example.com/guide');
  const [c] = await sql`SELECT * FROM contacts WHERE igsid = '900'`;
  assert.equal(c.custom_fields.source, 'comment');
  const tags = await sql`SELECT t.name FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = ${c.id}`;
  assert.deepEqual(tags.map((t: any) => t.name), ['lead']);
});

test('bad webhook signature is rejected', async () => {
  const r = await webhook({ object: 'instagram', entry: [] }, 'sha256=deadbeef');
  assert.equal(r.statusCode, 401);
});

test('DM keyword, welcome, default reply with cooldown, and input capture', async () => {
  const inputFlow = await api('POST', '/flows', {
    name: 'Collect email',
    graph: {
      nodes: [
        { id: 's', type: 'start', data: {} },
        { id: 'i', type: 'input', data: { text: 'What is your email?', field_key: 'email', validation: 'email', invalid_text: 'Hmm, that email looks wrong' } },
        { id: 'm', type: 'message', data: { text: 'Thanks! Saved {{field.email}}' } },
      ],
      edges: [{ source: 's', target: 'i' }, { source: 'i', target: 'm' }],
    },
  });
  assert.equal(inputFlow.statusCode, 200, inputFlow.body);
  let r = await api('POST', '/automations', { name: 'Email kw', trigger_type: 'dm_keyword', flow_id: inputFlow.json().id, config: { keywords: ['guide'], match: 'contains' } });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('POST', '/automations', { name: 'Welcome', trigger_type: 'welcome', config: { message: { text: 'Welcome {{first_name}}!' } } });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('POST', '/automations', { name: 'Default', trigger_type: 'default_reply', config: { message: { text: 'We will get back to you soon.' } } });
  assert.equal(r.statusCode, 200, r.body);

  const dm = (id: string, mid: string, text: string) =>
    webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id }, recipient: { id: IG_ID }, timestamp: Date.now(), message: { mid, text } }] }] });

  mock.reset();
  await dm('901', 'in1', 'hello there');
  await drainJobs();
  assert.equal(sends()[0]!.body.message.text, 'Welcome User!', 'welcome uses profile first name');

  mock.reset();
  await dm('901', 'in2', 'what are your hours?');
  await drainJobs();
  assert.equal(sends()[0]!.body.message.text, 'We will get back to you soon.');

  mock.reset();
  await dm('901', 'in3', 'still there?');
  await drainJobs();
  assert.equal(sends().length, 0, 'default reply cooldown');

  mock.reset();
  await dm('901', 'in4', 'send me the GUIDE');
  await drainJobs();
  assert.equal(sends()[0]!.body.message.text, 'What is your email?');
  mock.reset();
  await dm('901', 'in5', 'not-an-email');
  await drainJobs();
  assert.equal(sends()[0]!.body.message.text, 'Hmm, that email looks wrong');
  mock.reset();
  await dm('901', 'in6', 'me@example.com');
  await drainJobs();
  assert.equal(sends()[0]!.body.message.text, 'Thanks! Saved me@example.com');
});

test('story mention and quick replies', async () => {
  const f = await api('POST', '/flows', {
    name: 'Story thanks',
    graph: {
      nodes: [
        { id: 's', type: 'start', data: {} },
        { id: 'm', type: 'message', data: { text: 'Thanks for the mention! Want a discount?', quick_replies: [{ id: 'y', title: 'Yes' }, { id: 'n', title: 'No' }] } },
        { id: 'yes', type: 'message', data: { text: 'Code: LOVE10' } },
      ],
      edges: [{ source: 's', target: 'm' }, { source: 'm', sourceHandle: 'qr:y', target: 'yes' }],
    },
  });
  await api('POST', '/automations', { name: 'Mention', trigger_type: 'story_mention', flow_id: f.json().id, config: {} });
  mock.reset();
  await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id: '902' }, recipient: { id: IG_ID }, timestamp: Date.now(), message: { mid: 'sm1', attachments: [{ type: 'story_mention', payload: { url: 'https://cdn/story.jpg' } }] } }] }] });
  await drainJobs();
  const s = sends();
  assert.equal(s.length, 1);
  assert.equal(s[0]!.body.message.quick_replies.length, 2);
  const qr = s[0]!.body.message.quick_replies[0].payload;
  mock.reset();
  await webhook({ object: 'instagram', entry: [{ id: IG_ID, time: Date.now(), messaging: [{ sender: { id: '902' }, recipient: { id: IG_ID }, timestamp: Date.now(), message: { mid: 'sm2', text: 'Yes', quick_reply: { payload: qr } } }] }] });
  await drainJobs();
  assert.equal(sends()[0]!.body.message.text, 'Code: LOVE10');
});

test('inbox send respects the 24h window', async () => {
  const [c] = await sql`SELECT id FROM contacts WHERE igsid = '901'`;
  let r = await api('POST', `/contacts/${c.id}/messages`, { text: 'Hi from the inbox' });
  assert.equal(r.statusCode, 200, r.body);
  await sql`UPDATE contacts SET last_inbound_at = now() - interval '2 days' WHERE id = ${c.id}`;
  r = await api('POST', `/contacts/${c.id}/messages`, { text: 'late' });
  assert.equal(r.statusCode, 409);
  r = await api('POST', `/contacts/${c.id}/messages`, { text: 'late with human agent', human_agent: true });
  assert.equal(r.statusCode, 200);
  const last = sends().at(-1)!;
  assert.equal(last.body.tag, 'HUMAN_AGENT');
  await sql`UPDATE contacts SET last_inbound_at = now() WHERE id = ${c.id}`;
  r = await api('GET', `/contacts/${c.id}/messages`);
  assert.ok(r.json().length >= 6);
});

test('broadcast to a tag only reaches contacts in the window', async () => {
  // contact 900 has tag lead and is in window; add tag to 902 but move it out of the window
  const [c902] = await sql`SELECT id FROM contacts WHERE igsid = '902'`;
  await api('PATCH', `/contacts/${c902.id}`, { add_tags: ['lead'] });
  await sql`UPDATE contacts SET last_inbound_at = now() - interval '3 days' WHERE id = ${c902.id}`;
  let r = await api('POST', '/broadcasts/preview', { account_id: accountId, segment: { tags_any: ['lead'] } });
  assert.deepEqual(r.json(), { total: 2, reachable: 1 });
  mock.reset();
  r = await api('POST', '/broadcasts', { account_id: accountId, name: 'Promo', message: { text: 'New guide out, {{first_name}}!' }, segment: { tags_any: ['lead'] }, send_now: true });
  assert.equal(r.statusCode, 200, r.body);
  // jobs are spaced in time; run them now
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending'`;
  await drainJobs();
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending'`;
  await drainJobs();
  const [b] = await sql`SELECT * FROM broadcasts WHERE id = ${r.json().id}`;
  assert.equal(b.status, 'sent');
  assert.equal(b.sent_count, 1);
  assert.equal(b.skipped_count, 1);
  assert.equal(sends().length, 1);
});

test('schedule and publish a post', async () => {
  mock.reset();
  let r = await api('POST', '/posts', { account_id: accountId, post_type: 'carousel', media_urls: ['https://example.com/a.jpg', 'https://example.com/b.mp4'], caption: 'Hello' });
  assert.equal(r.statusCode, 200, r.body);
  await drainJobs();
  const [p] = await sql`SELECT * FROM scheduled_posts WHERE id = ${r.json().id}`;
  assert.equal(p.status, 'published', p.error);
  assert.ok(p.permalink);
  const creates = mock.calls.filter((c) => c.path.endsWith('/media') && c.method === 'POST');
  assert.equal(creates.length, 3);
  assert.equal(creates[1]!.query.media_type, 'VIDEO');
  assert.equal(creates[2]!.query.media_type, 'CAROUSEL');
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg', 'https://example.com/b.jpg'] });
  assert.equal(r.statusCode, 400);
});

test('AI info label is sent on the post container only and read back', async () => {
  const creates = () => mock.calls.filter((c) => c.path.endsWith('/media') && c.method === 'POST');
  // Off by default: no is_ai_generated sent
  mock.reset();
  let r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'] });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().is_ai_generated, false);
  await drainJobs();
  assert.equal(creates()[0]!.query.is_ai_generated, undefined);
  let [p] = await sql`SELECT * FROM scheduled_posts WHERE id = ${r.json().id}`;
  assert.equal(p.status, 'published', p.error);
  assert.equal(p.ai_label_confirmed, null);

  // Reel with the label on
  mock.reset();
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'reel', media_urls: ['https://example.com/a.mp4'], caption: 'AI reel', is_ai_generated: true });
  assert.equal(r.statusCode, 200, r.body);
  await drainJobs();
  assert.equal(creates()[0]!.query.is_ai_generated, 'true');
  assert.equal(creates()[0]!.query.media_type, 'REELS');
  [p] = await sql`SELECT * FROM scheduled_posts WHERE id = ${r.json().id}`;
  assert.equal(p.status, 'published', p.error);
  assert.equal(p.is_ai_generated, true);
  assert.equal(p.ai_label_confirmed, true);
  assert.ok(p.permalink);

  // Carousel: label on the carousel container, never on the children
  mock.reset();
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'carousel', media_urls: ['https://example.com/a.jpg', 'https://example.com/b.mp4'], is_ai_generated: true });
  await drainJobs();
  [p] = await sql`SELECT * FROM scheduled_posts WHERE id = ${r.json().id}`;
  assert.equal(p.status, 'published', p.error);
  assert.equal(p.ai_label_confirmed, true);
  const c = creates();
  assert.equal(c.length, 3);
  assert.equal(c[0]!.query.is_ai_generated, undefined);
  assert.equal(c[1]!.query.is_ai_generated, undefined);
  assert.equal(c[2]!.query.media_type, 'CAROUSEL');
  assert.equal(c[2]!.query.is_ai_generated, 'true');

  // Story with the label on
  mock.reset();
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'story_image', media_urls: ['https://example.com/s.jpg'], is_ai_generated: true });
  await drainJobs();
  assert.equal(creates()[0]!.query.media_type, 'STORIES');
  assert.equal(creates()[0]!.query.is_ai_generated, 'true');

  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], is_ai_generated: 'yes' });
  assert.equal(r.statusCode, 400);
});

test('analytics daily series has one row per day', async () => {
  const r = await api('GET', '/analytics/overview?days=7');
  assert.equal(r.json().daily.length, 7);
  assert.ok(r.json().daily.at(-1).received >= 1);
});

test('flows with unfinished steps save and run without failing', async () => {
  let r = await api('POST', '/flows', { name: 'Draft flow' });
  const fid = r.json().id;
  const graph = {
    nodes: [
      { id: 'start', type: 'start', data: {} },
      { id: 'm0', type: 'message', data: {} },
      { id: 'w1', type: 'webhook', data: { url: '', method: 'POST' } },
      { id: 'm1', type: 'message', data: { text: 'after webhook' } },
      { id: 'g1', type: 'goto', data: { flow_id: '' } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'm0', sourceHandle: 'next' },
      { id: 'e2', source: 'm0', target: 'w1', sourceHandle: 'next' },
      { id: 'e3', source: 'w1', target: 'm1', sourceHandle: 'error' },
      { id: 'e4', source: 'm1', target: 'g1', sourceHandle: 'next' },
    ],
  };
  r = await api('PUT', `/flows/${fid}`, { graph });
  assert.equal(r.statusCode, 200, r.body);
  const [c] = await sql`SELECT id FROM contacts WHERE igsid = '901'`;
  await sql`UPDATE contacts SET last_inbound_at = now() WHERE id = ${c.id}`;
  const before = sends().length;
  r = await api('POST', `/contacts/${c.id}/start-flow`, { flow_id: fid });
  assert.equal(r.statusCode, 200, r.body);
  await drainJobs();
  const out = sends().slice(before);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.body.message.text, 'after webhook');
  const [run] = await sql`SELECT status FROM flow_runs WHERE id = ${r.json().run_id}`;
  assert.notEqual(run.status, 'failed');
});

test('analytics and insights', async () => {
  let r = await api('GET', '/analytics/overview?days=7');
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().totals.automations_triggered >= 4);
  r = await api('GET', `/accounts/${accountId}/insights`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().totals.reach, 100);
  assert.equal(r.json().follower_series.length, 2);
});

test('MCP endpoint: auth, list tools, call tools', async () => {
  const rpc = (body: unknown, key = apiKey) =>
    app.inject({ method: 'POST', url: '/mcp', payload: body as any, headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' } });
  let r = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'iga_bad');
  assert.equal(r.statusCode, 401);
  r = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result.serverInfo.name, 'igauto');
  r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = r.json().result.tools.map((t: any) => t.name);
  for (const n of ['list_accounts', 'create_flow', 'create_automation', 'send_message', 'schedule_post', 'create_broadcast', 'get_flow_guide']) assert.ok(names.includes(n), n);
  const sp = r.json().result.tools.find((t: any) => t.name === 'schedule_post');
  assert.ok(sp.inputSchema.properties.is_ai_generated, 'schedule_post takes is_ai_generated');
  r = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_accounts', arguments: {} } });
  assert.match(r.json().result.content[0].text, /demo_shop/);
  r = await rpc({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'create_automation', arguments: { name: 'From agent', trigger_type: 'dm_keyword', account: '@demo_shop', config: { keywords: ['price'], message: { text: 'Prices start at $9' } } } },
  });
  assert.ok(!r.json().result.isError, r.body);
  r = await rpc({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'schedule_post', arguments: { account: '@demo_shop', post_type: 'image', media_urls: ['https://example.com/ai.jpg'], caption: 'made with AI', scheduled_at: '2030-01-01T10:00:00+03:00', is_ai_generated: true } },
  });
  assert.ok(!r.json().result.isError, r.body);
  const scheduled = JSON.parse(r.json().result.content[0].text);
  assert.equal(scheduled.is_ai_generated, true);
  await sql`DELETE FROM scheduled_posts WHERE id = ${scheduled.id}`;
  r = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'create_flow', arguments: { name: 'bad', graph: { nodes: [{ id: 'x', type: 'nope' }], edges: [] } } } });
  assert.equal(r.json().result.isError, true);
});

test('token errors mark the account', async () => {
  mock.state.failNextSend = { code: 190, message: 'Error validating access token' };
  const [c] = await sql`SELECT id FROM contacts WHERE igsid = '901'`;
  const r = await api('POST', `/contacts/${c.id}/messages`, { text: 'x' });
  assert.equal(r.statusCode, 502);
  const [a] = await sql`SELECT status FROM ig_accounts WHERE id = ${accountId}`;
  assert.equal(a.status, 'token_expired');
});

test('Unified login connects through Facebook Login for Business and then uses graph.facebook.com', async () => {
  let r = await api('PUT', '/settings/meta-app', { app_id: '1663358541620115', login_config_id: 'abc' });
  assert.equal(r.statusCode, 400);
  r = await api('PUT', '/settings/meta-app', { app_id: '1663358541620115', login_config_id: '1731701608350965' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().login_config_id, '1731701608350965');
  r = await app.inject({ method: 'GET', url: '/oauth/instagram/start', headers: { cookie } });
  const auth = new URL(r.headers.location);
  assert.match(auth.pathname, /\/dialog\/oauth$/);
  assert.equal(auth.searchParams.get('config_id'), '1731701608350965');
  assert.equal(auth.searchParams.get('client_id'), '1663358541620115');
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://igauto.test/oauth/instagram/callback');
  assert.equal(auth.searchParams.get('scope'), null);
  mock.reset();
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=mock-fb-code&state=${auth.searchParams.get('state')}`, headers: { cookie } });
  assert.match(decodeURIComponent(r.headers.location), /connected=demo_shop/);
  r = await api('GET', '/accounts');
  const acc = r.json().find((a: any) => a.username === 'demo_shop');
  assert.equal(acc.api_host, 'facebook');
  assert.equal(acc.token_expires_at, null, 'system user token does not expire');
  assert.equal(acc.followers_count, 1300);
  assert.equal(acc.webhook_subscribed, true);
  assert.ok(mock.calls.some((c) => c.fb && c.path.endsWith('/subscribed_apps')));
  // later calls for this account go to graph.facebook.com
  mock.reset();
  r = await api('POST', `/accounts/${acc.id}/sync`);
  assert.equal(r.statusCode, 200);
  assert.ok(mock.calls.length > 0 && mock.calls.every((c) => c.fb), 'all calls on graph.facebook.com');
  // switching back to Instagram login clears the configuration ID
  r = await api('PUT', '/settings/meta-app', { app_id: '1234567890123', login_config_id: '' });
  assert.equal(r.json().login_config_id, null);
});
