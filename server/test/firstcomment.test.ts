import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockGraph, MockGraph } from './mock-graph.js';

let mock: MockGraph;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let apiKey = '';
let accountId = '';

function api(method: string, url: string, payload?: unknown) {
  return app.inject({ method, url: `/api/v1${url}`, payload: payload as any, headers: { cookie, 'x-requested-with': 'igauto' } });
}
const rpc = (body: unknown) =>
  app.inject({ method: 'POST', url: '/mcp', payload: body as any, headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' } });
async function tool(name: string, args: any) {
  const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.statusCode, 200, r.body);
  const res = r.json().result;
  return { isError: !!res.isError, text: res.content[0].text as string, data: res.isError ? null : JSON.parse(res.content[0].text) };
}
/** Make every pending job due now and run them (retries included) */
async function runAll(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending'`;
    await drainJobs();
  }
}
const commentCalls = (mediaId: string) => mock.calls.filter((c) => c.method === 'POST' && c.path.endsWith(`/${mediaId}/comments`));
const post = async (id: string) => (await sql`SELECT * FROM scheduled_posts WHERE id = ${id}`)[0];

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
  r = await api('PUT', '/settings/meta-app', { app_id: '1234567890123', app_secret: 'abcdef0123456789abcdef0123456789' });
  assert.equal(r.statusCode, 200, r.body);
  r = await app.inject({ method: 'GET', url: '/oauth/instagram/start', headers: { cookie } });
  const state = new URL(r.headers.location).searchParams.get('state');
  r = await app.inject({ method: 'GET', url: `/oauth/instagram/callback?code=mock-code-123&state=${state}`, headers: { cookie } });
  assert.match(r.headers.location, /connected=demo_shop/);
  accountId = (await api('GET', '/accounts')).json()[0].id;
  apiKey = (await api('POST', '/api-keys', { name: 'agent' })).json().key;
  // an outgoing webhook, so the new events can be checked
  r = await api('POST', '/webhooks', { url: 'https://example.com/hook', events: ['post.first_comment_posted', 'post.first_comment_failed'] });
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
});

test('schedule_post with first_comment: comment goes up right after publishing, once', async () => {
  mock.reset();
  const when = new Date(Date.now() + 3600_000).toISOString();
  const r = await tool('schedule_post', { account: 'demo_shop', post_type: 'reel', media_urls: ['https://example.com/r.mp4'], caption: 'Budget reel', scheduled_at: when, first_comment: '  Comment BUDGET for the free sheet #budgeting  ' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.first_comment, 'Comment BUDGET for the free sheet #budgeting');
  assert.equal(r.data.first_comment_status, null);
  // not due yet: nothing happens
  await drainJobs();
  assert.equal((await post(r.data.id)).status, 'scheduled');
  // time comes
  await sql`UPDATE jobs SET run_at = now() WHERE type = 'post.publish' AND status = 'pending'`;
  await drainJobs(); // publish job + the comment job it queues (due at once)
  const p = await post(r.data.id);
  assert.equal(p.status, 'published');
  assert.equal(p.first_comment_status, 'posted', p.first_comment_error);
  assert.ok(p.first_comment_id);
  assert.ok(p.first_comment_at);
  const calls = commentCalls(p.ig_media_id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.query.message, 'Comment BUDGET for the free sheet #budgeting');
  // comment is posted after publishing
  const pubIdx = mock.calls.findIndex((c) => c.path.endsWith('/media_publish'));
  assert.ok(mock.calls.indexOf(calls[0]!) > pubIdx);
  // event recorded
  const ev = await sql`SELECT * FROM events WHERE type = 'post.first_comment_posted'`;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].data.post_id, r.data.id);
  // list_scheduled_posts shows it
  const list = await tool('list_scheduled_posts', {});
  const row = list.data.find((x: any) => x.id === r.data.id);
  assert.equal(row.first_comment_status, 'posted');
  // nothing more happens on later runs
  await runAll(3);
  assert.equal(commentCalls(p.ig_media_id).length, 1);
});

test('posts without a first comment do not comment; stories refuse one', async () => {
  mock.reset();
  let r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], caption: 'no comment' });
  assert.equal(r.statusCode, 200, r.body);
  await drainJobs();
  const p = await post(r.json().id);
  assert.equal(p.status, 'published');
  assert.equal(p.first_comment_status, null);
  assert.equal(mock.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/comments')).length, 0);
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'story_image', media_urls: ['https://example.com/s.jpg'], first_comment: 'hi' });
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /Stories have no comments/);
  const m = await tool('schedule_post', { account: 'demo_shop', post_type: 'story_video', media_urls: ['https://example.com/s.mp4'], first_comment: 'hi' });
  assert.equal(m.isError, true);
  // empty / blank first comment = none
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], first_comment: '   ', scheduled_at: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().first_comment, null);
  // limits
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], first_comment: 'x'.repeat(2201) });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], first_comment: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' ') });
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /30 hashtags/);
});

test('a failing comment is retried; a lost answer does not make a second copy', async () => {
  mock.reset();
  mock.state.failComments = { times: 2, status: 500, error: { message: 'Temporary error', code: 2 } };
  let r = await api('POST', '/posts', { account_id: accountId, post_type: 'carousel', media_urls: ['https://example.com/a.jpg', 'https://example.com/b.jpg'], first_comment: 'Save this for later' });
  assert.equal(r.statusCode, 200, r.body);
  await drainJobs();
  let p = await post(r.json().id);
  assert.equal(p.status, 'published');
  assert.equal(p.first_comment_status, 'pending');
  assert.match(p.first_comment_error, /Temporary error/);
  // the retry is queued soon (backoff 15 s)
  const [job] = await sql`SELECT * FROM jobs WHERE type = 'post.first_comment' AND status = 'pending'`;
  assert.ok(new Date(job.run_at).getTime() - Date.now() < 20_000);
  await runAll();
  p = await post(r.json().id);
  assert.equal(p.first_comment_status, 'posted');
  assert.equal(p.first_comment_attempts, 3);
  assert.equal(commentCalls(p.ig_media_id).length, 3);

  // lost response: Instagram made the comment but answered with an error
  mock.reset();
  mock.state.loseNextCommentResponse = true;
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], first_comment: 'Only once please' });
  await runAll();
  p = await post(r.json().id);
  assert.equal(p.first_comment_status, 'posted');
  assert.equal(commentCalls(p.ig_media_id).length, 1, 'no second POST');
  assert.equal(mock.state.comments[p.ig_media_id]!.filter((c: any) => c.text === 'Only once please').length, 1);
  assert.ok(p.first_comment_id);
});

test('permanent failure: marked failed with the reason, event sent, post stays published; retry posts it', async () => {
  mock.reset();
  mock.state.failComments = { times: 99, status: 400, error: { message: 'Comments are turned off for this post', code: 100 } };
  const r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], first_comment: 'Hello' });
  await runAll(12);
  let p = await post(r.json().id);
  assert.equal(p.status, 'published');
  assert.equal(p.error, null);
  assert.equal(p.first_comment_status, 'failed');
  assert.match(p.first_comment_error, /turned off/);
  assert.equal(commentCalls(p.ig_media_id).length, 6);
  assert.equal((await sql`SELECT * FROM events WHERE type = 'post.first_comment_failed'`).length, 1);
  // try again from the app (or MCP set_first_comment) once fixed
  mock.state.failComments = undefined;
  const res = await api('PUT', `/posts/${p.id}/first-comment`, { text: 'Hello again' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().first_comment_status, 'pending');
  await runAll();
  p = await post(p.id);
  assert.equal(p.first_comment_status, 'posted');
  assert.equal(p.first_comment, 'Hello again');
  // already posted: refuse a second one
  const again = await api('PUT', `/posts/${p.id}/first-comment`, { text: 'third' });
  assert.equal(again.statusCode, 409);
});

test('token expired: stops at once and marks the account', async () => {
  mock.reset();
  const r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], first_comment: 'x' });
  // publish first, then break the token for the comment
  mock.state.failComments = { times: 99, status: 400, error: { message: 'Error validating access token', code: 190 } };
  await runAll();
  const p = await post(r.json().id);
  assert.equal(p.status, 'published');
  assert.equal(p.first_comment_status, 'failed');
  assert.equal(commentCalls(p.ig_media_id).length, 1);
  mock.state.failComments = undefined;
  await sql`UPDATE ig_accounts SET status = 'active' WHERE id = ${accountId}`;
});

test('set_first_comment on a scheduled post: add, change, remove; posts already scheduled keep working', async () => {
  mock.reset();
  const when = new Date(Date.now() + 3600_000).toISOString();
  // an "old" post scheduled before this feature: no first comment at all
  let r = await api('POST', '/posts', { account_id: accountId, post_type: 'reel', media_urls: ['https://example.com/r.mp4'], scheduled_at: when });
  const id = r.json().id;
  let t = await tool('set_first_comment', { post_id: id, text: 'Added later' });
  assert.equal(t.isError, false, t.text);
  assert.equal(t.data.first_comment, 'Added later');
  t = await tool('set_first_comment', { post_id: id, text: 'Changed' });
  assert.equal(t.data.first_comment, 'Changed');
  t = await tool('set_first_comment', { post_id: id, text: '' });
  assert.equal(t.data.first_comment, null);
  t = await tool('set_first_comment', { post_id: id, text: 'Final text' });
  await sql`UPDATE jobs SET run_at = now() WHERE type = 'post.publish' AND status = 'pending'`;
  await drainJobs();
  const p = await post(id);
  assert.equal(p.status, 'published');
  assert.equal(p.first_comment_status, 'posted');
  assert.equal(commentCalls(p.ig_media_id)[0]!.query.message, 'Final text');
  // a published post with no first comment can get one now
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'] });
  await drainJobs();
  t = await tool('set_first_comment', { post_id: r.json().id, text: 'Late comment' });
  assert.equal(t.data.first_comment_status, 'pending');
  await drainJobs();
  assert.equal((await post(r.json().id)).first_comment_status, 'posted');
  // stories and cancelled posts refuse
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'story_image', media_urls: ['https://example.com/s.jpg'], scheduled_at: when });
  t = await tool('set_first_comment', { post_id: r.json().id, text: 'x' });
  assert.equal(t.isError, true);
  r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://example.com/a.jpg'], scheduled_at: when });
  await api('POST', `/posts/${r.json().id}/cancel`);
  t = await tool('set_first_comment', { post_id: r.json().id, text: 'x' });
  assert.equal(t.isError, true);
});

test('MCP schedule_post and set_first_comment describe the pin limit', async () => {
  const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const tools = r.json().result.tools;
  const sp = tools.find((x: any) => x.name === 'schedule_post');
  assert.ok(sp.inputSchema.properties.first_comment);
  assert.match(sp.description, /cannot pin/);
  assert.ok(tools.find((x: any) => x.name === 'set_first_comment'));
});
