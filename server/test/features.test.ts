import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startMockGraph, MockGraph } from './mock-graph.js';
import { startMockAi, MockAi, defaultAnswer } from './mock-ai.js';

let mock: MockGraph;
let mockAi: MockAi;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let clientCookie = '';
let apiKey = '';
let clientKey = '';
let accountId = '';
let clientWs = '';
let mainWs = '';
const APP_SECRET = 'abcdef0123456789abcdef0123456789';
const IG_ID = '17841400000000001';
const CLIENT_IG = '17841400000000999';

function sign(body: string) {
  return 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(body).digest('hex');
}
async function webhook(payload: unknown) {
  const body = JSON.stringify(payload);
  return app.inject({ method: 'POST', url: '/webhooks/instagram', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) } });
}
function api(method: string, url: string, payload?: unknown, extra: Record<string, string> = {}) {
  return app.inject({ method, url: `/api/v1${url}`, payload: payload as any, headers: { cookie, 'x-requested-with': 'igauto', ...extra } });
}
function capi(method: string, url: string, payload?: unknown) {
  return app.inject({ method, url: `/api/v1${url}`, payload: payload as any, headers: { cookie: clientCookie, 'x-requested-with': 'igauto' } });
}
function dm(from: string, mid: string, text: string, igId = IG_ID) {
  return webhook({ object: 'instagram', entry: [{ id: igId, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: igId }, timestamp: Date.now(), message: { mid, text } }] }] });
}
function sends() {
  return mock.calls.filter((c) => c.path.endsWith('/messages') && c.method === 'POST');
}
function sentTexts() {
  return sends().map((c) => c.body.message?.text ?? c.body.message?.attachment?.payload?.text ?? '');
}
const rpc = (key: string, body: unknown) =>
  app.inject({ method: 'POST', url: '/mcp', payload: body as any, headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' } });
async function tool(key: string, name: string, args: any) {
  const r = await rpc(key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.statusCode, 200, r.body);
  const res = r.json().result;
  return { isError: !!res.isError, text: res.content[0].text as string, data: res.isError ? null : JSON.parse(res.content[0].text) };
}

before(async () => {
  mock = await startMockGraph();
  mockAi = await startMockAi();
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.IG_OAUTH_BASE_URL = mock.url;
  process.env.IG_API_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.FB_OAUTH_BASE_URL = mock.url + '/fb';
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
  mainWs = (await api('GET', '/me')).json().workspace.id;
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
  await mockAi?.close();
});

// ------------------------------------------------------------------ workspaces

test('workspaces: main holds existing data; owner creates a client workspace and a client login', async () => {
  let r = await api('GET', '/me');
  assert.equal(r.json().agency, true);
  assert.equal(r.json().workspace.is_main, true);
  r = await api('POST', '/workspaces', { name: 'Client A' });
  assert.equal(r.statusCode, 200, r.body);
  clientWs = r.json().id;
  assert.equal(r.json().allow_apify, false, 'new workspaces do not spend the owner\'s Apify money');
  r = await api('POST', `/workspaces/${clientWs}/users`, { email: 'client@example.com', password: 'client-password-1', name: 'Client' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().role, 'client');
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'client@example.com', password: 'client-password-1' } });
  assert.equal(r.statusCode, 200);
  clientCookie = String(r.headers['set-cookie']).split(';')[0]!;
  r = await capi('GET', '/me');
  assert.equal(r.json().agency, false);
  assert.equal(r.json().workspace.id, clientWs);
  assert.equal(r.json().workspaces.length, 1);
  r = await api('GET', '/workspaces');
  assert.equal(r.json().length, 2);
  r = await capi('GET', '/workspaces');
  assert.equal(r.json().length, 1, 'a client only sees its own workspace');
});

test('workspaces: a client sees nothing of the main workspace and cannot change owner settings', async () => {
  // Main workspace data
  await dm('500', 'mw1', 'hello from main');
  await drainJobs();
  let r = await api('GET', '/contacts');
  const mainContact = r.json().items[0];
  assert.ok(mainContact);
  r = await api('POST', '/tags', { name: 'vip' });
  assert.equal(r.statusCode, 200);
  r = await api('POST', '/flows', { name: 'Main flow' });
  const mainFlow = r.json().id;

  // Client sees none of it
  assert.deepEqual((await capi('GET', '/accounts')).json(), []);
  assert.equal((await capi('GET', '/contacts')).json().total, 0);
  assert.equal((await capi('GET', `/contacts/${mainContact.id}`)).statusCode, 404);
  assert.equal((await capi('GET', `/contacts/${mainContact.id}/messages`)).json().length, 0);
  assert.equal((await capi('GET', `/flows/${mainFlow}`)).statusCode, 404);
  assert.equal((await capi('DELETE', `/flows/${mainFlow}`)).statusCode, 404);
  assert.equal((await capi('GET', `/accounts/${accountId}`)).statusCode, 404);
  assert.deepEqual((await capi('GET', '/tags')).json(), []);
  // Same tag name is allowed in each workspace
  r = await capi('POST', '/tags', { name: 'vip' });
  assert.equal(r.statusCode, 200);
  assert.equal((await api('GET', '/tags')).json().filter((t: any) => t.name === 'vip').length, 1);
  // Client cannot point its automation at the main workspace's flow or account
  r = await capi('POST', '/automations', { name: 'x', trigger_type: 'dm_keyword', flow_id: mainFlow, config: { keywords: ['hi'] } });
  assert.equal(r.statusCode, 404);
  r = await capi('POST', '/automations', { name: 'x', trigger_type: 'dm_keyword', account_id: accountId, config: { keywords: ['hi'], message: { text: 'yo' } } });
  assert.equal(r.statusCode, 404);
  // Owner-only things
  assert.equal((await capi('PUT', '/settings/meta-app', { app_id: '1234567890123' })).statusCode, 403);
  assert.equal((await capi('POST', '/workspaces', { name: 'mine' })).statusCode, 403);
  assert.equal((await capi('GET', '/logs/jobs')).statusCode, 403);
  assert.equal((await capi('PUT', '/settings/apify', { token: null })).statusCode, 403);
  const settings = (await capi('GET', '/settings')).json();
  assert.equal(settings.meta_app.configured, true);
  assert.equal(settings.meta_app.verify_token, undefined, 'clients do not see the verify token');
  // Users list shows only the client's own workspace
  const users = (await capi('GET', '/users')).json();
  assert.deepEqual(users.map((u: any) => u.email), ['client@example.com']);
  assert.ok(!(await api('GET', '/users')).json().some((u: any) => u.email === 'client@example.com'));
});

test('workspaces: owner switches workspace with X-Workspace; accounts connect into the chosen workspace', async () => {
  let r = await api('GET', '/me', undefined, { 'x-workspace': clientWs });
  assert.equal(r.json().workspace.id, clientWs);
  assert.equal((await api('GET', '/tags', undefined, { 'x-workspace': clientWs })).json().length, 1);
  // The same Instagram account cannot be connected in a second workspace
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/start?workspace=${clientWs}`, headers: { cookie } });
  let state = new URL(r.headers.location).searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=mock-code-123&state=${state}`, headers: { cookie } });
  assert.match(decodeURIComponent(r.headers.location).replace(/\+/g, ' '), /already connected in another workspace/);
  // A different Instagram account connects into the client workspace
  const save = { igId: mock.state.igId, username: mock.state.username };
  mock.state.igId = CLIENT_IG;
  mock.state.username = 'client_shop';
  r = await app.inject({ method: 'GET', url: '/oauth/instagram/start', headers: { cookie: clientCookie } });
  state = new URL(r.headers.location).searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=mock-code-123&state=${state}`, headers: { cookie: clientCookie } });
  assert.match(r.headers.location, /connected=client_shop/);
  Object.assign(mock.state, save);
  const clientAccounts = (await capi('GET', '/accounts')).json();
  assert.deepEqual(clientAccounts.map((a: any) => a.username), ['client_shop']);
  assert.deepEqual((await api('GET', '/accounts')).json().map((a: any) => a.username), ['demo_shop']);
  // Client API key: MCP only sees the client's workspace
  r = await capi('POST', '/api-keys', { name: 'client agent' });
  assert.equal(r.statusCode, 200, r.body);
  clientKey = r.json().key;
  const tools = await tool(clientKey, 'list_accounts', {});
  assert.deepEqual(tools.data.map((a: any) => a.username), ['client_shop']);
  const own = await tool(apiKey, 'list_accounts', {});
  assert.deepEqual(own.data.map((a: any) => a.username), ['demo_shop']);
  const peek = await tool(clientKey, 'get_contact', { contact_id: (await api('GET', '/contacts')).json().items[0].id });
  assert.equal(peek.isError, true, 'client key cannot read a main-workspace contact');
});

test('workspaces: automations and webhooks only run in their own workspace', async () => {
  // A workspace-wide automation in the client workspace answers its own account, not the main one
  let r = await capi('POST', '/automations', { name: 'Client hi', trigger_type: 'dm_keyword', config: { keywords: ['pricing'], message: { text: 'Client prices here' } } });
  assert.equal(r.statusCode, 200, r.body);
  mock.reset();
  await dm('501', 'mw2', 'pricing please');
  await drainJobs();
  assert.ok(!sentTexts().includes('Client prices here'), 'main account is not answered by the client automation');
  mock.reset();
  await dm('601', 'cw1', 'pricing please', CLIENT_IG);
  await drainJobs();
  assert.ok(sentTexts().includes('Client prices here'));
  // Outgoing webhook of the client workspace gets only its own events
  r = await capi('POST', '/webhooks', { name: 'client hook', url: 'http://127.0.0.1:9/hook', events: ['message.received'] });
  assert.equal(r.statusCode, 200);
  await sql`DELETE FROM jobs`;
  await dm('502', 'mw3', 'another main message');
  let jobs = await sql`SELECT * FROM jobs WHERE type = 'webhook.deliver'`;
  assert.equal(jobs.length, 0, 'main events do not go to the client webhook');
  await dm('602', 'cw2', 'client message', CLIENT_IG);
  await drainJobs().catch(() => {});
  jobs = await sql`SELECT * FROM jobs WHERE type = 'webhook.deliver'`;
  assert.ok(jobs.length >= 1);
  await sql`DELETE FROM jobs`;
});

test('workspaces: delete needs the name and removes everything in it', async () => {
  let r = await api('POST', '/workspaces', { name: 'Temp' });
  const id = r.json().id;
  r = await api('DELETE', `/workspaces/${id}`, { confirm_name: 'wrong' });
  assert.equal(r.statusCode, 400);
  r = await api('DELETE', `/workspaces/${id}`, { confirm_name: 'Temp' });
  assert.equal(r.statusCode, 200);
  r = await api('DELETE', `/workspaces/${mainWs}`, { confirm_name: 'Main' });
  assert.equal(r.statusCode, 400, 'main workspace stays');
});

// ------------------------------------------------------------------ AI providers

let openaiProvider = '';
let claudeProvider = '';
test('AI providers: OpenAI-compatible and Anthropic-compatible, keys encrypted, models listed, test call', async () => {
  let r = await api('POST', '/ai/providers', { name: 'Test OpenAI', kind: 'openai_compatible', base_url: `${mockAi.url}/v1/`, api_key: 'sk-test', default_model: 'gpt-test-mini' });
  assert.equal(r.statusCode, 200, r.body);
  openaiProvider = r.json().id;
  assert.equal(r.json().is_default, true, 'first provider is the default');
  assert.equal(r.json().base_url, `${mockAi.url}/v1`);
  assert.equal(r.json().api_key_enc, undefined);
  assert.equal(r.json().has_key, true);
  const [row] = await sql`SELECT api_key_enc FROM ai_providers WHERE id = ${openaiProvider}`;
  assert.ok(!row.api_key_enc.includes('sk-test'), 'key encrypted at rest');
  r = await api('GET', `/ai/providers/${openaiProvider}/models`);
  assert.deepEqual(r.json().models.map((m: any) => m.id), ['gpt-test', 'gpt-test-mini']);
  r = await api('POST', `/ai/providers/${openaiProvider}/test`, {});
  assert.equal(r.json().ok, true, r.body);
  const call = mockAi.calls.at(-1)!;
  assert.equal(call.body.model, 'gpt-test-mini');
  assert.equal(call.body.max_tokens, 400, 'compatible APIs get max_tokens');
  assert.equal(call.body.messages[0].role, 'system');

  r = await api('POST', '/ai/providers', { name: 'Test Claude', kind: 'anthropic_compatible', base_url: `${mockAi.url}/anthropic`, api_key: 'sk-ant-test', default_model: 'claude-test-1' });
  assert.equal(r.statusCode, 200, r.body);
  claudeProvider = r.json().id;
  assert.equal(r.json().is_default, false);
  r = await api('GET', `/ai/providers/${claudeProvider}/models`);
  assert.deepEqual(r.json().models.map((m: any) => m.id), ['claude-test-1']);
  r = await api('POST', `/ai/providers/${claudeProvider}/test`, {});
  assert.equal(r.json().ok, true, r.body);
  const ac = mockAi.calls.at(-1)!;
  assert.equal(ac.path, '/anthropic/v1/messages');
  assert.equal(ac.headers['x-api-key'], 'sk-ant-test');
  assert.equal(typeof ac.body.system, 'string');

  // Wrong key gives a readable error
  r = await api('PATCH', `/ai/providers/${claudeProvider}`, { api_key: 'wrong' });
  assert.equal(r.statusCode, 200);
  r = await api('POST', `/ai/providers/${claudeProvider}/test`, {});
  assert.equal(r.json().ok, false);
  assert.match(r.json().message, /HTTP 401.*check the API key/);
  r = await api('PATCH', `/ai/providers/${claudeProvider}`, { api_key: 'sk-ant-test' });
  // Validation
  r = await api('POST', '/ai/providers', { name: 'x', kind: 'openai_compatible', api_key: 'k' });
  assert.equal(r.statusCode, 400, 'compatible APIs need a base URL');
  r = await api('POST', '/ai/providers', { name: 'x', kind: 'openai' });
  assert.equal(r.statusCode, 400, 'OpenAI needs a key');
  // Built-in providers get their official URLs
  r = await api('POST', '/ai/providers', { name: 'OpenRouter', kind: 'openrouter', api_key: 'sk-or-x', default_model: 'some/model' });
  assert.equal(r.json().base_url, 'https://openrouter.ai/api/v1');
  await api('DELETE', `/ai/providers/${r.json().id}`);
  // Providers are per workspace
  assert.deepEqual((await capi('GET', '/ai/providers')).json().providers, []);
  // Usage is logged
  r = await api('GET', '/ai/usage');
  assert.ok(r.json().some((u: any) => u.purpose === 'test' && u.calls >= 2));
});

test('AI providers: helpers', async () => {
  const ai = await import('../src/services/ai.js');
  assert.deepEqual(ai.normalizeMessages([{ role: 'assistant', content: 'hi' }, { role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }]),
    [{ role: 'user', content: 'a\nb' }, { role: 'assistant', content: 'c' }]);
  assert.deepEqual(ai.extractJson('Sure! ```json\n{"a": "x}"}\n```'), { a: 'x}' });
  assert.deepEqual(ai.extractJson('blah {"reply":"hi","n":{"x":1}} trailing'), { reply: 'hi', n: { x: 1 } });
  assert.equal(ai.extractJson('no json'), null);
});

// ------------------------------------------------------------------ AI DM assistant

let agentId = '';
test('AI assistant: needs a provider and knowledge to turn on; test chat sends nothing', async () => {
  let r = await capi('POST', '/ai/agents', { active: true, knowledge: 'x' });
  assert.equal(r.statusCode, 400, 'client workspace has no provider');
  r = await api('POST', '/ai/agents', { active: true });
  assert.equal(r.statusCode, 400, 'no knowledge yet');
  r = await api('POST', '/ai/agents', {
    name: 'Shop assistant', account_id: accountId, active: false, reply_delay_seconds: 0,
    knowledge: 'Couples budget planner PDF. Price: $9. Link: https://shop.example.com/planner',
    instructions: 'Be warm and short.', handoff_message: 'I am getting a teammate for you 🙏',
  });
  assert.equal(r.statusCode, 200, r.body);
  agentId = r.json().id;
  r = await api('POST', '/ai/agents', { account_id: accountId });
  assert.equal(r.statusCode, 409, 'one assistant per account');
  mock.reset();
  r = await api('POST', '/ai/agents/test', { agent_id: agentId, messages: [{ role: 'user', text: 'How much is the planner?' }] });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().reply, /\$9/);
  assert.equal(r.json().handoff, false);
  const sys = mockAi.calls.at(-1)!.body.messages[0].content;
  assert.match(sys, /Couples budget planner PDF/);
  assert.match(sys, /Be warm and short/);
  assert.equal(sends().length, 0, 'test chat sends nothing to Instagram');
  r = await api('POST', '/ai/agents/test', { agent_id: agentId, overrides: { handoff_keywords: ['manager'] }, messages: [{ role: 'user', text: 'Can I talk to a manager?' }] });
  assert.equal(r.json().handoff, true);
  // Unsaved settings can be tried with the Claude provider
  r = await api('POST', '/ai/agents/test', { overrides: { provider_id: claudeProvider, knowledge: 'Price: $15', instructions: '' }, messages: [{ role: 'user', text: 'price?' }] });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().reply, /\$15/);
  r = await api('PATCH', `/ai/agents/${agentId}`, { active: true });
  assert.equal(r.statusCode, 200, r.body);
});

test('AI assistant: answers DMs from the knowledge inside the 24h window', async () => {
  // A welcome automation would normally answer a first message: the assistant replaces it while on
  await api('POST', '/automations', { name: 'Welcome', trigger_type: 'welcome', account_id: accountId, config: { message: { text: 'Welcome!' } } });
  mock.reset();
  const before = mockAi.calls.length;
  await dm('700', 'ai1', 'Hi! How much is the planner?');
  await drainJobs();
  const texts = sentTexts();
  assert.equal(texts.length, 1, JSON.stringify(texts));
  assert.match(texts[0]!, /\$9/);
  const call = mockAi.calls.at(-1)!;
  assert.equal(mockAi.calls.length, before + 1);
  assert.equal(call.body.messages.at(-1).content, 'Hi! How much is the planner?');
  const [msg] = await sql`SELECT source FROM messages WHERE direction = 'out' ORDER BY created_at DESC LIMIT 1`;
  assert.equal(msg.source, 'ai');
  const ev = await sql`SELECT * FROM events WHERE type = 'ai.replied'`;
  assert.equal(ev.length, 1);
  // The conversation history goes with the next question
  mock.reset();
  await dm('700', 'ai2', 'ok and what else do you sell?');
  await drainJobs();
  assert.equal(sends().length, 1);
  const hist = mockAi.calls.at(-1)!.body.messages.filter((m: any) => m.role !== 'system');
  assert.deepEqual(hist.map((m: any) => m.role), ['user', 'assistant', 'user']);
  // Keyword automations still win
  await api('POST', '/automations', { name: 'Guide', trigger_type: 'dm_keyword', account_id: accountId, config: { keywords: ['guide'], message: { text: 'Here is the guide' } } });
  mock.reset();
  const n = mockAi.calls.length;
  await dm('700', 'ai3', 'send the guide');
  await drainJobs();
  assert.deepEqual(sentTexts(), ['Here is the guide']);
  assert.equal(mockAi.calls.length, n, 'AI not called when an automation answered');
});

test('AI assistant: hands off when unsure or asked, tags and pauses the person', async () => {
  mock.reset();
  await dm('701', 'ho1', 'I want a refund now');
  await drainJobs();
  assert.deepEqual(sentTexts(), ['I am getting a teammate for you 🙏']);
  const [c] = await sql`SELECT * FROM contacts WHERE igsid = '701'`;
  assert.ok(new Date(c.automation_paused_until).getTime() > Date.now() + 600 * 60_000, 'paused for about 12 hours');
  const tags = await sql`SELECT t.name FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = ${c.id}`;
  assert.deepEqual(tags.map((t: any) => t.name), ['needs-human']);
  assert.equal((await sql`SELECT * FROM events WHERE type = 'ai.handoff'`).length, 1);
  // Paused: no more AI replies
  mock.reset();
  await dm('701', 'ho2', 'hello?');
  await drainJobs();
  assert.equal(sends().length, 0);
  // Keyword hand-off does not call the model
  const n = mockAi.calls.length;
  await dm('702', 'ho3', 'can I talk to a real person please');
  await drainJobs();
  assert.equal(mockAi.calls.length, n);
  assert.equal((await sql`SELECT * FROM events WHERE type = 'ai.handoff'`).length, 2);
});

test('AI assistant: provider errors do not send anything; several quick messages get one answer', async () => {
  mock.reset();
  mockAi.state.failNext = { status: 429, message: 'Rate limit' };
  await dm('703', 'er1', 'hello there');
  await drainJobs();
  assert.equal(sends().length, 0);
  const [f] = await sql`SELECT data FROM events WHERE type = 'ai.failed' ORDER BY id DESC LIMIT 1`;
  assert.match(f.data.error, /429/);
  // debounce: with a delay, two messages produce one job and one reply
  await api('PATCH', `/ai/agents/${agentId}`, { reply_delay_seconds: 5 });
  mock.reset();
  await dm('704', 'db1', 'hi');
  await dm('704', 'db2', 'how much is it?');
  await drainJobs(); // processes both webhooks; the delayed reply is not due yet
  assert.equal(sends().length, 0);
  const jobs = await sql`SELECT * FROM jobs WHERE type = 'ai.reply' AND status = 'pending'`;
  assert.equal(jobs.length, 1);
  await sql`UPDATE jobs SET run_at = now() WHERE type = 'ai.reply' AND status = 'pending'`;
  await drainJobs();
  assert.equal(sends().length, 1);
  assert.equal(mockAi.calls.at(-1)!.body.messages.at(-1).content, 'hi\nhow much is it?');
  await api('PATCH', `/ai/agents/${agentId}`, { reply_delay_seconds: 0 });
  const { splitReply, matchesHandoffKeyword, parseDecision } = await import('../src/services/aiAgent.js');
  const parts = splitReply('word '.repeat(500));
  assert.ok(parts.length >= 2 && parts.every((p) => p.length <= 1000));
  assert.equal(matchesHandoffKeyword('Can I speak to an AGENT?', ['agent']), 'agent');
  assert.equal(matchesHandoffKeyword('agentic stuff', ['agent']), null);
  assert.deepEqual(parseDecision('plain answer'), { reply: 'plain answer', handoff: false, reason: '' });
  assert.equal(parseDecision('{broken').handoff, true);
});

test('AI assistant: MCP tools', async () => {
  const list = await tool(apiKey, 'get_ai_assistant', {});
  assert.equal(list.data[0].name, 'Shop assistant');
  assert.match(list.data[0].knowledge, /\$9/);
  const t = await tool(apiKey, 'test_ai_assistant', { assistant_id: agentId, messages: [{ role: 'user', text: 'price?' }] });
  assert.match(t.data.reply, /\$9/);
  const s = await tool(apiKey, 'save_ai_assistant', { assistant_id: agentId, instructions: 'Use emojis.' });
  assert.equal(s.data.instructions, 'Use emojis.');
  const c = await tool(clientKey, 'get_ai_assistant', {});
  assert.deepEqual(c.data, [], 'client key sees only its own assistant');
  await api('PATCH', `/ai/agents/${agentId}`, { active: false });
});

// ------------------------------------------------------------------ outlier -> Reel script

let postId = '';
test('Reel scripts: outlier post -> hooks, beats, caption, hashtags', async () => {
  const [n] = await sql`INSERT INTO competitor_niches (workspace_id, name) VALUES (${mainWs}, 'budgeting') RETURNING id`;
  const [c] = await sql`INSERT INTO competitors (niche_id, username, followers_count) VALUES (${n.id}, 'money_lied', 12000) RETURNING id`;
  const [p] = await sql`INSERT INTO competitor_posts (competitor_id, niche_id, media_id, permalink, caption, view_count, like_count, comments_count, engagement, metric, outlier_score, is_outlier, media_type, product_type, posted_at)
    VALUES (${c.id}, ${n.id}, 'm1', 'https://www.instagram.com/reel/abc/', 'We split rent 50/50 and it almost ended us', 90000, 3000, 200, 3200, 'views', 8.5, true, 'VIDEO', 'REELS', now() - interval '3 days') RETURNING id`;
  postId = p.id;
  await api('PATCH', `/accounts/${accountId}`, { brand_notes: 'Faceless couples budgeting page, sells a $9 planner' });
  let r = await api('POST', '/ideas/generate', { post_ids: [postId], account_id: accountId, notes: 'Mention the planner' });
  assert.equal(r.statusCode, 200, r.body);
  const ideaId = r.json()[0].id;
  assert.equal(r.json()[0].status, 'generating');
  await drainJobs();
  r = await api('GET', `/ideas/${ideaId}`);
  const idea = r.json();
  assert.equal(idea.status, 'ready', idea.error);
  assert.equal(idea.hooks.length, 5);
  assert.equal(idea.script.beats.length, 2);
  assert.deepEqual(idea.hashtags, ['couplesfinance', 'budgeting', 'moneytips'], 'hashtags cleaned of #');
  assert.equal(idea.source_username, 'money_lied');
  const prompt = mockAi.calls.at(-1)!.body.messages.at(-1).content;
  assert.match(prompt, /We split rent 50\/50/);
  assert.match(prompt, /Faceless couples budgeting page/);
  assert.match(prompt, /Mention the planner/);
  assert.match(prompt, /8\.5x/);
  // edit + status
  r = await api('PATCH', `/ideas/${ideaId}`, { status: 'planned', hooks: ['My hook'] });
  assert.equal(r.json().status, 'planned');
  assert.deepEqual(r.json().hooks, ['My hook']);
  // a broken answer marks the script failed with a reason, and it can be retried
  mockAi.state.answer = () => 'Sorry, I cannot do that.';
  r = await api('POST', `/ideas/${ideaId}/regenerate`, { provider_id: claudeProvider });
  await drainJobs();
  r = await api('GET', `/ideas/${ideaId}`);
  assert.equal(r.json().status, 'failed');
  assert.match(r.json().error, /expected format/);
  mockAi.state.answer = defaultAnswer;
  await api('POST', `/ideas/${ideaId}/regenerate`, {});
  await drainJobs();
  assert.equal((await api('GET', `/ideas/${ideaId}`)).json().status, 'ready');
  assert.equal(mockAi.calls.at(-1)!.path, '/anthropic/v1/messages', 'provider choice is kept');
  // client workspace cannot use the main workspace's posts
  r = await capi('POST', '/ideas/generate', { post_ids: [postId] });
  assert.equal(r.statusCode, 400, 'client has no provider');
  // MCP
  const m = await tool(apiKey, 'generate_reel_script', { post_ids: [postId], account: '@demo_shop' });
  assert.equal(m.data[0].status, 'ready', m.text);
  const l = await tool(apiKey, 'list_reel_scripts', { status: 'ready' });
  assert.ok(l.data.length >= 2);
});

// ------------------------------------------------------------------ sales

let productId = '';
test('Sales: product, sales flow asks for the email and sends a personal checkout link', async () => {
  let r = await api('POST', '/products', { name: 'Couples Budget Planner', price_text: '$9', checkout_url: 'http://buy.stripe.com/abc' });
  assert.equal(r.statusCode, 400, 'checkout link must be https');
  r = await api('POST', '/products', {
    name: 'Couples Budget Planner', price_text: '$9', checkout_url: 'https://buy.stripe.com/test_abc',
    delivery_url: 'https://files.example.com/planner.pdf', delivery_message: 'Thank you {{first_name}}! Your planner is here:',
  });
  assert.equal(r.statusCode, 200, r.body);
  productId = r.json().id;
  r = await api('POST', `/products/${productId}/sales-automation`, { keyword: 'planner', account_id: accountId });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().automation.active, false, 'created turned off');
  await api('PATCH', `/automations/${r.json().automation.id}`, { active: true });
  mock.reset();
  await dm('800', 's1', 'I want the planner');
  await drainJobs();
  assert.match(sentTexts()[0]!, /email/);
  await dm('800', 's2', 'not an email');
  await drainJobs();
  assert.match(sentTexts()[1]!, /does not look right/);
  await dm('800', 's3', 'Buyer@Example.com');
  await drainJobs();
  const last = sends().at(-1)!.body.message.attachment.payload;
  assert.equal(last.template_type, 'button');
  assert.match(last.text, /Couples Budget Planner \(\$9\)/);
  const url = new URL(last.buttons[0].url);
  assert.equal(url.hostname, 'buy.stripe.com');
  const ref = url.searchParams.get('client_reference_id')!;
  assert.match(ref, /^ig[0-9a-f]{18}$/);
  assert.equal(url.searchParams.get('prefilled_email'), 'buyer@example.com');
  r = await api('GET', '/orders');
  assert.equal(r.json()[0].status, 'pending');
  assert.equal(r.json()[0].email, 'buyer@example.com');
});

function stripeSig(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

test('Sales: Stripe webhook marks the order paid, tags the buyer and DMs the download', async () => {
  const settings = (await api('GET', '/settings/payments')).json();
  assert.match(settings.urls.stripe, /^https:\/\/igauto\.test\/webhooks\/payments\/[A-Za-z0-9_-]+\/stripe$/);
  const path = new URL(settings.urls.stripe).pathname;
  let r = await app.inject({ method: 'POST', url: path, payload: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 400, 'no secret yet');
  r = await api('PUT', '/settings/payments', { stripe_secret: 'nope' });
  assert.equal(r.statusCode, 400);
  const secret = 'whsec_testsecret1234567890';
  r = await api('PUT', '/settings/payments', { stripe_secret: secret });
  assert.equal(r.json().has_stripe_secret, true);
  const [order] = await sql`SELECT * FROM orders WHERE status = 'pending'`;
  const event = { type: 'checkout.session.completed', data: { object: { id: 'cs_test_1', client_reference_id: order.ref, payment_status: 'paid', amount_total: 900, currency: 'usd', customer_details: { email: 'buyer@example.com' }, payment_intent: 'pi_1' } } };
  const body = JSON.stringify(event);
  r = await app.inject({ method: 'POST', url: path, payload: body, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSig(body, 'whsec_wrong') } });
  assert.equal(r.statusCode, 401);
  r = await app.inject({ method: 'POST', url: path, payload: body, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSig(body, secret, Math.floor(Date.now() / 1000) - 3600) } });
  assert.equal(r.statusCode, 401, 'old signatures are refused');
  mock.reset();
  r = await app.inject({ method: 'POST', url: path, payload: body, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSig(body, secret) } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result, 'paid');
  await drainJobs();
  const [o] = await sql`SELECT * FROM orders WHERE id = ${order.id}`;
  assert.equal(o.status, 'paid');
  assert.equal(Number(o.amount), 9);
  assert.equal(o.currency, 'USD');
  assert.equal(o.delivery_status, 'sent');
  const dl = sends().at(-1)!.body.message.attachment.payload;
  assert.match(dl.text, /^Thank you User! Your planner is here:/, 'first name of the contact');
  assert.equal(dl.buttons[0].url, 'https://files.example.com/planner.pdf');
  const tags = await sql`SELECT t.name FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id JOIN contacts c ON c.id = ct.contact_id WHERE c.igsid = '800'`;
  assert.ok(tags.some((t: any) => t.name === 'buyer'));
  // Stripe retries the same event: recorded once
  r = await app.inject({ method: 'POST', url: path, payload: body, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSig(body, secret) } });
  assert.equal(r.json().result, 'already recorded');
  // Refund
  const refund = JSON.stringify({ type: 'charge.refunded', data: { object: { id: 'ch_1', payment_intent: 'pi_1' } } });
  r = await app.inject({ method: 'POST', url: path, payload: refund, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSig(refund, secret) } });
  assert.equal(r.json().result, 'refunded');
  // Summary
  r = await api('GET', '/orders/summary');
  assert.equal(r.json().links_sent, 1);
});

test('Sales: Lemon Squeezy, Gumroad and the signed generic webhook; email matching; manual mark paid', async () => {
  const settings = (await api('GET', '/settings/payments')).json();
  // Lemon Squeezy: match by the email the person gave in DMs (no ref)
  await api('PUT', '/settings/payments', { lemonsqueezy_secret: 'lemon-secret' });
  const [c] = await sql`SELECT id FROM contacts WHERE igsid = '800'`;
  const lemon = JSON.stringify({ meta: { event_name: 'order_created', custom_data: {} }, data: { id: '555', attributes: { status: 'paid', user_email: 'BUYER@example.com', total: 1500, currency: 'USD' } } });
  let r = await app.inject({ method: 'POST', url: new URL(settings.urls.lemonsqueezy).pathname, payload: lemon, headers: { 'content-type': 'application/json', 'x-signature': crypto.createHmac('sha256', 'lemon-secret').update(lemon).digest('hex') } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result, 'paid');
  const [lo] = await sql`SELECT * FROM orders WHERE provider = 'lemonsqueezy'`;
  assert.equal(lo.contact_id, c.id, 'matched to the contact by email');
  assert.equal(Number(lo.amount), 15);
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.lemonsqueezy).pathname, payload: lemon, headers: { 'content-type': 'application/json', 'x-signature': 'bad' } });
  assert.equal(r.statusCode, 401);
  // Gumroad: form post, ref in url_params
  const [pending] = await sql`INSERT INTO orders (workspace_id, product_id, account_id, contact_id, ref) VALUES (${mainWs}, ${productId}, ${accountId}, ${c.id}, 'igabc123') RETURNING *`;
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.gumroad).pathname, payload: 'sale_id=g1&email=x%40y.com&price=700&currency=usd&url_params%5Bigauto_ref%5D=igabc123', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await sql`SELECT status FROM orders WHERE id = ${pending.id}`)[0].status, 'paid');
  // Wrong token
  r = await app.inject({ method: 'POST', url: '/webhooks/payments/aaaaaaaaaaaaaaaaaaaaaaaa/gumroad', payload: 'sale_id=g2', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.statusCode, 404);
  // Generic, signed with the workspace secret; unmatched buyer is kept
  const gen = JSON.stringify({ event: 'paid', email: 'stranger@example.com', amount: 5, currency: 'INR', order_id: 'rzp_1' });
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.generic).pathname, payload: gen, headers: { 'content-type': 'application/json', 'x-igauto-signature': 'sha256=' + crypto.createHmac('sha256', settings.generic_secret).update(gen).digest('hex') } });
  assert.equal(r.json().result, 'paid (no matching Instagram contact)');
  await drainJobs();
  const [u] = await sql`SELECT * FROM orders WHERE provider = 'generic'`;
  assert.equal(u.delivery_status, 'skipped');
  // Manual mark paid
  const [p2] = await sql`INSERT INTO orders (workspace_id, product_id, account_id, contact_id, ref) VALUES (${mainWs}, ${productId}, ${accountId}, ${c.id}, 'igmanual1') RETURNING *`;
  mock.reset();
  r = await api('POST', `/orders/${p2.id}/mark-paid`);
  assert.equal(r.statusCode, 200, r.body);
  await drainJobs();
  assert.equal((await sql`SELECT delivery_status FROM orders WHERE id = ${p2.id}`)[0].delivery_status, 'sent');
  assert.equal(sends().length, 1, 'delivered once');
  r = await api('POST', `/orders/${p2.id}/mark-paid`);
  assert.equal(r.statusCode, 409);
  // A client cannot see the main workspace's orders, or use its payment URL secret
  assert.deepEqual((await capi('GET', '/orders')).json(), []);
  assert.notEqual((await capi('GET', '/settings/payments')).json().urls.stripe, settings.urls.stripe);
  // Outside the 24h window the DM is not sent but the order is still paid
  await sql`UPDATE contacts SET last_inbound_at = now() - interval '2 days' WHERE id = ${c.id}`;
  const [p3] = await sql`INSERT INTO orders (workspace_id, product_id, account_id, contact_id, ref) VALUES (${mainWs}, ${productId}, ${accountId}, ${c.id}, 'iglate1') RETURNING *`;
  await api('POST', `/orders/${p3.id}/mark-paid`);
  await drainJobs();
  assert.equal((await sql`SELECT delivery_status FROM orders WHERE id = ${p3.id}`)[0].delivery_status, 'outside_window');
  // Product in use cannot be deleted
  r = await api('DELETE', `/products/${productId}`);
  assert.equal(r.statusCode, 409);
  // Helpers
  const { personalLink } = await import('../src/services/sales.js');
  assert.match(personalLink('https://shop.lemonsqueezy.com/buy/abc', 'igx', 'a@b.co'), /checkout%5Bcustom%5D%5Bigauto_ref%5D=igx/);
  assert.match(personalLink('https://aijaz.gumroad.com/l/planner', 'igx'), /igauto_ref=igx/);
});

function stdSig(body: string, key: Buffer, id = 'msg_' + crypto.randomBytes(6).toString('hex'), ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
}

test('Sales: Whop and Polar webhooks (Standard Webhooks signatures)', async () => {
  const { verifyStandardWebhook, personalLink } = await import('../src/services/sales.js');
  // Published Standard Webhooks test vector
  assert.equal(verifyStandardWebhook({ 'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330', 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' },
    Buffer.from('{"test": 2432232314}'), 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 300, 1614265330 * 1000), true);
  assert.equal(verifyStandardWebhook({ 'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330', 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' },
    Buffer.from('{"test": 2432232314}'), 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 300, (1614265330 + 3600) * 1000), false, 'old timestamp');

  const settings = (await api('GET', '/settings/payments')).json();
  assert.match(settings.urls.whop, /\/whop$/);
  assert.match(settings.urls.polar, /\/polar$/);
  const [c] = await sql`SELECT id FROM contacts WHERE igsid = '800'`;

  // Whop: no secret yet
  const whopBody = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { id: 'pay_1', status: 'paid', currency: 'usd', total: { amount: '29.99', currency: 'usd' }, customer_email: 'buyer@example.com', billing_reason: 'one_time' } });
  let r = await app.inject({ method: 'POST', url: new URL(settings.urls.whop).pathname, payload: whopBody, headers: stdSig(whopBody, Buffer.from('ws_abc')) });
  assert.equal(r.statusCode, 400);
  r = await api('PUT', '/settings/payments', { whop_secret: 'ws_' + 'a1b2c3d4e5f6'.repeat(3) });
  assert.equal(r.json().has_whop_secret, true);
  const whopSecret = 'ws_' + 'a1b2c3d4e5f6'.repeat(3);
  // Wrong secret, then the right one (key = the secret string, as Whop's SDK uses it)
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.whop).pathname, payload: whopBody, headers: stdSig(whopBody, Buffer.from('ws_wrong')) });
  assert.equal(r.statusCode, 401);
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.whop).pathname, payload: whopBody, headers: stdSig(whopBody, Buffer.from(whopSecret)) });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result, 'paid');
  const [wo] = await sql`SELECT * FROM orders WHERE provider = 'whop'`;
  assert.equal(wo.contact_id, c.id, 'matched by email');
  assert.equal(Number(wo.amount), 29.99);
  assert.equal(wo.currency, 'USD');
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.whop).pathname, payload: whopBody, headers: stdSig(whopBody, Buffer.from(whopSecret)) });
  assert.equal(r.json().result, 'already recorded');
  // Renewal payments are not new sales
  const renew = JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_2', currency: 'usd', total: { amount: '29.99' }, customer_email: 'buyer@example.com', billing_reason: 'subscription_cycle' } });
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.whop).pathname, payload: renew, headers: stdSig(renew, Buffer.from(whopSecret)) });
  assert.equal(r.json().result, 'ignored');
  // Refund
  const wref = JSON.stringify({ type: 'refund.created', data: { id: 'rf_1', status: 'succeeded', payment: { id: 'pay_1' } } });
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.whop).pathname, payload: wref, headers: stdSig(wref, Buffer.from(whopSecret)) });
  assert.equal(r.json().result, 'refunded');

  // Polar: spec-style secret (whsec_ + base64 key), ref from the checkout link's reference_id
  const polarKey = crypto.randomBytes(24);
  const polarSecret = 'whsec_' + polarKey.toString('base64');
  r = await api('PUT', '/settings/payments', { polar_secret: polarSecret });
  assert.equal(r.json().has_polar_secret, true);
  const [po] = await sql`INSERT INTO orders (workspace_id, product_id, account_id, contact_id, ref) VALUES (${mainWs}, ${productId}, ${accountId}, ${c.id}, 'igpolar1') RETURNING *`;
  const polarBody = JSON.stringify({ type: 'order.paid', timestamp: new Date().toISOString(), data: { id: 'ord_1', status: 'paid', paid: true, total_amount: 1900, currency: 'usd', billing_reason: 'purchase', metadata: { reference_id: 'igpolar1' }, customer: { email: 'someone@else.com' } } });
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.polar).pathname, payload: polarBody, headers: stdSig(polarBody, Buffer.from('nope')) });
  assert.equal(r.statusCode, 401);
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.polar).pathname, payload: polarBody, headers: stdSig(polarBody, polarKey) });
  assert.equal(r.statusCode, 200, r.body);
  const [pp] = await sql`SELECT * FROM orders WHERE id = ${po.id}`;
  assert.equal(pp.status, 'paid');
  assert.equal(Number(pp.amount), 19);
  assert.equal(pp.provider_order_id, 'ord_1');
  // Older Polar secrets: key is the secret string itself
  await api('PUT', '/settings/payments', { polar_secret: 'polar_whs_legacysecret123' });
  const cycle = JSON.stringify({ type: 'order.paid', data: { id: 'ord_2', total_amount: 1900, currency: 'usd', billing_reason: 'subscription_cycle', metadata: {}, customer: { email: 'x@y.com' } } });
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.polar).pathname, payload: cycle, headers: stdSig(cycle, Buffer.from('polar_whs_legacysecret123')) });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result, 'ignored', 'renewals are not new sales');
  const pref = JSON.stringify({ type: 'order.refunded', data: { id: 'ord_1', status: 'refunded' } });
  r = await app.inject({ method: 'POST', url: new URL(settings.urls.polar).pathname, payload: pref, headers: stdSig(pref, Buffer.from('polar_whs_legacysecret123')) });
  assert.equal(r.json().result, 'refunded');
  await drainJobs();

  // Checkout links
  const pl = new URL(personalLink('https://buy.polar.sh/polar_cl_abc', 'igx', 'a@b.co'));
  assert.equal(pl.searchParams.get('reference_id'), 'igx');
  assert.equal(pl.searchParams.get('customer_email'), 'a@b.co');
  assert.equal(personalLink('https://whop.com/checkout/plan_abc', 'igx', 'a@b.co'), 'https://whop.com/checkout/plan_abc');
  // Secrets are validated and can be removed
  assert.equal((await api('PUT', '/settings/payments', { whop_secret: 'bad secret!' })).statusCode, 400);
  assert.equal((await api('PUT', '/settings/payments', { whop_secret: null })).json().has_whop_secret, false);
});

test('Sales: MCP tools', async () => {
  const p = await tool(apiKey, 'list_products', {});
  assert.equal(p.data[0].name, 'Couples Budget Planner');
  const o = await tool(apiKey, 'list_orders', { status: 'paid' });
  assert.ok(o.data.length >= 3);
  const s = await tool(apiKey, 'get_sales_summary', {});
  assert.ok(s.data.paid >= 3);
  const g = await tool(apiKey, 'get_flow_guide', {});
  assert.match(g.data, /checkout/);
});

// ------------------------------------------------------------------ giveaways

test('Giveaways: reads every comment, applies the rules, picks winners securely', async () => {
  const comments: any[] = [];
  for (let i = 0; i < 120; i++) {
    comments.push({ id: `gc${i}`, text: i % 3 === 0 ? `WIN @friend${i} @pal${i}` : i % 3 === 1 ? `win @friend${i}` : 'nice!', username: `user${i % 100}`, from: { id: `u${i % 100}`, username: `user${i % 100}` }, timestamp: new Date(Date.now() - 2 * 86400_000 + i * 60_000).toISOString() });
  }
  comments.push({ id: 'gcown', text: 'WIN @a @b', username: 'demo_shop', from: { id: IG_ID, username: 'demo_shop' }, timestamp: new Date(Date.now() - 86400_000).toISOString() });
  mock.state.comments['media_1'] = comments;
  let r = await api('POST', '/giveaways', { account_id: accountId, media_id: 'missing_1' });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/giveaways', { account_id: accountId, media_id: 'media_1', title: 'Planner giveaway', rules: { winners: 3, backups: 2, keyword: 'win', min_mentions: 2 } });
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().id;
  assert.match(r.json().media_permalink, /media_1/);
  r = await api('POST', `/giveaways/${id}/draw`);
  assert.equal(r.json().status, 'drawing');
  await drainJobs();
  const g = (await api('GET', `/giveaways/${id}`)).json();
  assert.equal(g.status, 'drawn', g.message);
  assert.equal(g.comments_read, 121, 'all pages read');
  // eligible: i%3===0 (two mentions) => 40 comments, but users repeat (i%100): ids 0..99 => 40 unique minus repeats of u0..u19 for i 100..119 with i%3==0
  const expected = new Set(comments.filter((c, i) => i < 120 && i % 3 === 0).map((c) => c.from.id)).size;
  assert.equal(g.eligible_count, expected);
  assert.equal(g.winners.length, 3);
  assert.equal(g.backups.length, 2);
  const all = [...g.winners, ...g.backups].map((w: any) => w.username);
  assert.equal(new Set(all).size, 5, 'no one wins twice');
  assert.ok(!all.includes('demo_shop'));
  assert.match(g.entrants_hash, /^[0-9a-f]{64}$/);
  r = await api('GET', `/giveaways/${id}/entries?eligible=false`);
  assert.ok(r.json().some((e: any) => e.reason === 'your own account'));
  assert.ok(r.json().some((e: any) => /fewer than 2/.test(e.reason)));
  r = await api('GET', `/giveaways/${id}/entries.csv`);
  assert.match(r.headers['content-type'], /text\/csv/);
  assert.equal(r.body.split('\n').length, 122);
  // must follow: only people Instagram confirms as followers win
  for (let i = 0; i < 100; i++) mock.state.noConsent[`u${i}`] = true;
  delete mock.state.noConsent['u3'];
  delete mock.state.noConsent['u6'];
  mock.state.followers['u3'] = true;
  r = await api('PATCH', `/giveaways/${id}`, { rules: { winners: 2, backups: 0, keyword: 'win', min_mentions: 2, must_follow: true, unknown_follow: 'exclude' } });
  await api('POST', `/giveaways/${id}/draw`);
  await drainJobs();
  const g2 = (await api('GET', `/giveaways/${id}`)).json();
  assert.deepEqual(g2.winners.map((w: any) => w.username), ['user3'], 'u6 does not follow, everyone else unknown');
  assert.match(g2.message, /Only 1 of 2/);
  // notify winners: one private reply DM to their comment
  mock.reset();
  r = await api('POST', `/giveaways/${id}/notify`, { message: 'You won {{username}}! 🎉', private_reply: true, public_reply: true });
  assert.equal(r.statusCode, 200, r.body);
  const dmCall = sends().at(-1)!;
  assert.equal(dmCall.body.recipient.comment_id, 'gc3');
  assert.equal(dmCall.body.message.text, 'You won @user3! 🎉');
  assert.ok(mock.calls.some((c) => c.path === '/gc3/replies'));
  // Helpers
  const G = await import('../src/services/giveaways.js');
  assert.equal(G.countMentions('hi @a.b and @c_d, email x@y.com'), 2);
  const sh = G.secureShuffle([1, 2, 3, 4, 5]);
  assert.deepEqual([...sh].sort(), [1, 2, 3, 4, 5]);
  // client cannot see it; MCP
  assert.equal((await capi('GET', `/giveaways/${id}`)).statusCode, 404);
  const l = await tool(apiKey, 'list_giveaways', {});
  assert.equal(l.data[0].id, id);
  const cg = await tool(apiKey, 'create_giveaway', { account: '@demo_shop', media_id: 'media_1', winners: 1, keyword: 'win' });
  const d = await tool(apiKey, 'draw_giveaway', { giveaway_id: cg.data.id });
  assert.equal(d.data.status, 'drawn', d.text);
  assert.equal(d.data.winners.length, 1);
});

test('MCP lists the new tools', async () => {
  const r = await rpc(apiKey, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const names = r.json().result.tools.map((t: any) => t.name);
  for (const n of ['list_ai_providers', 'get_ai_assistant', 'save_ai_assistant', 'test_ai_assistant', 'generate_reel_script', 'list_reel_scripts', 'update_reel_script',
    'list_products', 'create_product', 'create_sales_automation', 'list_orders', 'get_sales_summary', 'create_giveaway', 'draw_giveaway', 'list_giveaways']) {
    assert.ok(names.includes(n), n);
  }
});
