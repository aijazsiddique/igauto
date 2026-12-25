import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockGraph, MockGraph } from './mock-graph.js';
import { startMockApify, MockApify } from './mock-apify.js';

let mock: MockGraph;
let ap: MockApify;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let C: typeof import('../src/services/competitors.js');
let cookie = '';
let apiKey = '';
const IG_ID = '17841400000000001';
const H = 3600_000;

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

/** Official-API media for a page: `n` posts with ~100 engagement and ~1000 views; specials override by index */
function media(prefix: string, n: number, specials: Record<number, any> = {}) {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const reel = i % 2 === 0;
    out.push({
      id: `${prefix}_m${i}`,
      caption: `Post ${i} #budget #couples with @partner`,
      like_count: 90 + (i % 5) * 5,
      comments_count: 10,
      ...(reel ? { view_count: 1000 + (i % 3) * 100 } : {}),
      media_type: reel ? 'VIDEO' : 'IMAGE',
      media_product_type: reel ? 'REELS' : 'FEED',
      permalink: `https://www.instagram.com/${reel ? 'reel' : 'p'}/${prefix}${i}/`,
      timestamp: new Date(Date.now() - (i + 2) * 24 * H).toISOString(),
      media_url: `https://cdn.example.com/${prefix}${i}.jpg`,
      ...(specials[i] ?? {}),
    });
  }
  return out;
}

/** Apify-shaped post */
function apost(user: string, i: number, extra: any = {}) {
  return {
    id: `${user}${i}`,
    shortCode: `${user}SC${i}`,
    url: `https://www.instagram.com/p/${user}SC${i}/`,
    type: 'Image',
    productType: 'feed',
    caption: `apify post ${i} #money`,
    hashtags: ['money'],
    mentions: [],
    likesCount: 50,
    commentsCount: 5,
    timestamp: new Date(Date.now() - (i + 2) * 24 * H).toISOString(),
    displayUrl: `https://cdn.example.com/${user}${i}.jpg`,
    ownerUsername: user,
    ...extra,
  };
}

before(async () => {
  mock = await startMockGraph();
  ap = await startMockApify();
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.APIFY_BASE_URL = ap.url;
  process.env.COMPETITOR_SCAN_GAP_MS = '0';
  process.env.PUBLIC_URL = 'https://igauto.test';
  process.env.LOG_LEVEL = 'error';
  const db = await import('../src/db.js');
  sql = db.sql;
  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const { migrate } = await import('../src/migrate.js');
  await migrate();
  const { buildApp } = await import('../src/app.js');
  app = await buildApp();
  await app.ready();
  ({ drainJobs } = await import('../src/jobs.js'));
  C = await import('../src/services/competitors.js');
  let r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', name: 'Aijaz' } });
  assert.equal(r.statusCode, 200, r.body);
  cookie = String(r.headers['set-cookie']).split(';')[0]!;
  r = await api('POST', '/api-keys', { name: 'agent' });
  apiKey = r.json().key;
  assert.ok(apiKey);
  // A Unified-login account (graph.facebook.com), which can use Business Discovery
  const { encrypt } = await import('../src/crypto.js');
  await sql`INSERT INTO ig_accounts (workspace_id, ig_id, app_scoped_id, username, access_token_enc, api_host, status)
    VALUES ((SELECT id FROM workspaces WHERE is_main), ${IG_ID}, ${IG_ID}, 'moneydatesclub', ${encrypt('system-user-token')}, 'facebook', 'active')`;
});

after(async () => {
  await app?.close();
  await sql?.end({ timeout: 2 });
  await mock?.close();
  await ap?.close();
});

test('scan schedule: next run on the chosen days and local hour', () => {
  // Thursday 2026-12-24 21:57 in Qatar (18:57Z). Mon+Thu at 09:00 Qatar -> Monday 2026-12-28 06:00Z
  const from = new Date('2026-12-24T18:57:00Z');
  assert.equal(C.nextScanTime([1, 4], 9, 'Asia/Qatar', from)!.toISOString(), '2026-12-28T06:00:00.000Z');
  // Same day later hour
  assert.equal(C.nextScanTime([4], 22, 'Asia/Qatar', from)!.toISOString(), '2026-12-24T19:00:00.000Z');
  // India (+05:30): Friday 08:00 IST -> 02:30Z
  assert.equal(C.nextScanTime([5], 8, 'Asia/Kolkata', from)!.toISOString(), '2026-12-25T02:30:00.000Z');
  // Exactly at the slot -> next week
  assert.equal(C.nextScanTime([1], 9, 'Asia/Qatar', new Date('2026-12-28T06:00:00Z'))!.toISOString(), '2027-01-04T06:00:00.000Z');
  assert.equal(C.normalizeUsername('https://www.instagram.com/Money_Lied/'), 'money_lied');
  assert.equal(C.normalizeUsername('@twomoves.money'), 'twomoves.money');
  assert.equal(C.normalizeUsername('bad name!'), null);
  assert.equal(C.median([5, 1, 3]), 3);
  assert.equal(C.median([4, 1, 3, 2]), 2.5);
});

test('Apify settings: token is stored encrypted and never returned', async () => {
  let r = await api('GET', '/settings/apify');
  assert.equal(r.json().has_token, false);
  assert.equal(r.json().actorId, 'apify~instagram-scraper');
  r = await api('PUT', '/settings/apify', { token: 'short' });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/settings/apify/test', { token: 'apify_api_wrongtoken000000000000' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /rejected/);
  r = await api('POST', '/settings/apify/test', { token: ap.state.token });
  assert.equal(r.json().username, 'aijaz-test');
  // Save settings, but turned off for now (first tests run with the official API only)
  r = await api('PUT', '/settings/apify', { token: ap.state.token, monthlyBudgetUsd: 2, maxChargePerRunUsd: 0.25, useForDiscovery: false, useForScanFallback: false });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().has_token, true);
  assert.equal(r.json().token_hint, '…cdef');
  assert.ok(!JSON.stringify(r.json()).includes(ap.state.token));
  const [row] = await sql`SELECT value FROM settings WHERE key = 'apify'`;
  assert.ok(!JSON.stringify(row.value).includes(ap.state.token), 'token must be encrypted at rest');
  r = await api('PUT', '/settings/apify', { monthly_budget_usd: -1 });
  assert.equal(r.statusCode, 400);
});

let nicheId = '';

test('official API scan: Business Discovery, paging, outliers by views and by engagement', async () => {
  // rival_one: 70 posts (two pages), post 4 is a Reel with 10x views, post 7 is an image with 8x engagement
  mock.state.bd['rival_one'] = {
    profile: { id: '900001', username: 'rival_one', name: 'Rival One', biography: 'Couples money', followers_count: 25000, follows_count: 10, media_count: 70 },
    media: media('r1', 70, { 4: { view_count: 10500, like_count: 300 }, 7: { like_count: 790, comments_count: 10 } }),
  };
  let r = await api('POST', '/competitors/niches', { name: 'Couples budgeting', target_count: 5, posts_per_scan: 60, discover: false, usernames: ['@rival_one', 'https://instagram.com/personal_two/', 'moneydatesclub', 'not valid!'] });
  assert.equal(r.statusCode, 200, r.body);
  nicheId = r.json().id;
  assert.deepEqual(r.json().keywords, ['Couples budgeting']);
  assert.ok(r.json().next_scan_at);
  r = await api('GET', `/competitors/niches/${nicheId}/competitors`);
  assert.deepEqual(r.json().map((c: any) => c.username).sort(), ['personal_two', 'rival_one'], 'own account and invalid names are skipped');

  r = await api('POST', `/competitors/niches/${nicheId}/scan`);
  assert.equal(r.json().queued, true);
  r = await api('POST', `/competitors/niches/${nicheId}/scan`);
  assert.equal(r.json().queued, true, 'second request while queued is harmless');
  await drainJobs();

  const bdCalls = mock.calls.filter((c) => c.fb && String(c.query.fields ?? '').startsWith('business_discovery'));
  assert.ok(bdCalls.some((c) => c.query.fields!.includes('.after(50)')), 'reads the second page');
  assert.ok(bdCalls.every((c) => c.path === `/${IG_ID}`));

  const comps = (await api('GET', `/competitors/niches/${nicheId}/competitors`)).json();
  const one = comps.find((c: any) => c.username === 'rival_one');
  assert.equal(one.followers_count, 25000);
  assert.equal(one.data_source, 'official');
  assert.equal(one.post_count, 60);
  const two = comps.find((c: any) => c.username === 'personal_two');
  assert.equal(two.status, 'error');
  assert.match(two.status_message, /Apify/);

  r = await api('GET', `/competitors/posts?niche_id=${nicheId}&outliers=true`);
  const outs = r.json();
  assert.equal(outs.length, 2, JSON.stringify(outs.map((o: any) => [o.shortcode, o.outlier_score])));
  assert.equal(outs[0].shortcode, 'r14');
  assert.equal(outs[0].metric, 'views');
  assert.ok(outs[0].outlier_score >= 9);
  assert.equal(outs[0].permalink, 'https://www.instagram.com/reel/r14/');
  assert.equal(outs[1].shortcode, 'r17');
  assert.equal(outs[1].metric, 'engagement');
  assert.ok(outs[1].outlier_score >= 7);
  assert.deepEqual(outs[1].hashtags, ['budget', 'couples']);
  assert.deepEqual(outs[1].mentions, ['partner']);
  assert.equal(outs[1].engagement, 800);
  assert.equal(Number(outs[1].engagement_rate), 0.032);

  const niche = (await api('GET', `/competitors/niches/${nicheId}`)).json();
  assert.equal(niche.scan_status, 'done');
  assert.equal(niche.outlier_count, 2);
  assert.match(niche.scan_message, /Scanned 1 of 2 pages.*personal accounts/);
  const scans = (await api('GET', `/competitors/scans?niche_id=${nicheId}`)).json();
  assert.equal(scans[0].kind, 'scan');
  assert.equal(scans[0].status, 'partial');
  assert.equal(scans[0].official_calls, 3); // 2 pages for rival_one + 1 failed for personal_two
  assert.equal(scans[0].apify_runs, 0);
});

test('re-scan updates counts without duplicates; threshold change re-scores', async () => {
  // Post 7's likes grow; a new post appears
  const page = mock.state.bd['rival_one']!;
  page.media[7].like_count = 1190;
  page.media.unshift({ ...page.media[1], id: 'r1_new', permalink: 'https://www.instagram.com/p/r1new/', timestamp: new Date(Date.now() - 2 * H).toISOString(), like_count: 5000 });
  await api('POST', `/competitors/niches/${nicheId}/scan`);
  await drainJobs();
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM competitor_posts WHERE niche_id = ${nicheId}`;
  assert.equal(n, 61);
  const posts = (await api('GET', `/competitors/posts?niche_id=${nicheId}&outliers=true&sort=engagement`)).json();
  assert.equal(posts[0].shortcode, 'r1new', 'a brand-new post can already be an outlier');
  assert.equal(posts.find((p: any) => p.shortcode === 'r17').like_count, 1190);
  // Raise the threshold: the Reel (about 9.5x its median views) drops out
  let r = await api('PATCH', `/competitors/niches/${nicheId}`, { outlier_threshold: 10 });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('GET', `/competitors/posts?niche_id=${nicheId}&outliers=true`);
  assert.deepEqual(r.json().map((p: any) => p.shortcode).sort(), ['r17', 'r1new']);
  await api('PATCH', `/competitors/niches/${nicheId}`, { outlier_threshold: 3 });
  r = await api('PATCH', `/competitors/niches/${nicheId}`, { min_followers: 5000, max_followers: 100 });
  assert.equal(r.statusCode, 400);
  r = await api('PATCH', `/competitors/niches/${nicheId}`, { timezone: 'Mars/Base' });
  assert.equal(r.statusCode, 400);
});

test('Apify fallback for personal accounts, with cost tracking', async () => {
  ap.state.profiles['personal_two'] = {
    id: '555', username: 'personal_two', fullName: 'Personal Two', biography: 'not a business', followersCount: 8000, followsCount: 50, postsCount: 30,
    isBusinessAccount: false, private: false,
    latestPosts: Array.from({ length: 12 }, (_, i) => apost('personal_two', i, i === 3 ? { type: 'Video', productType: 'clips', videoPlayCount: 90000 } : i % 2 === 0 ? { type: 'Video', productType: 'clips', videoPlayCount: 9000 } : {})),
  };
  ap.state.posts['personal_two'] = Array.from({ length: 10 }, (_, i) => apost('personal_two', 20 + i, { likesCount: i === 0 ? 900 : 50 }));
  await api('PUT', '/settings/apify', { useForScanFallback: true });
  await api('PATCH', `/competitors/${(await C.resolveCompetitor('personal_two', nicheId)).id}`, { status: 'active' });
  await api('PATCH', `/competitors/niches/${nicheId}`, { posts_per_scan: 30 });
  const before = ap.runs.length;
  await api('POST', `/competitors/niches/${nicheId}/scan`);
  await drainJobs();
  const runs = ap.runs.slice(before);
  assert.equal(runs.length, 2, 'one details run and one posts run, batched');
  assert.equal(runs[0]!.input.resultsType, 'details');
  assert.deepEqual(runs[0]!.input.directUrls, ['https://www.instagram.com/personal_two/']);
  assert.equal(runs[0]!.query.maxTotalChargeUsd, '0.25');
  assert.equal(runs[1]!.input.resultsType, 'posts');
  assert.equal(runs[1]!.input.resultsLimit, 30);

  const two = (await api('GET', `/competitors/niches/${nicheId}/competitors`)).json().find((c: any) => c.username === 'personal_two');
  assert.equal(two.status, 'active');
  assert.equal(two.data_source, 'apify');
  assert.equal(two.followers_count, 8000);
  assert.equal(two.post_count, 22);
  const outs = (await api('GET', `/competitors/posts?competitor_id=${two.id}&outliers=true`)).json();
  const codes = outs.map((o: any) => o.shortcode).sort();
  assert.deepEqual(codes, ['personal_twoSC20', 'personal_twoSC3'], JSON.stringify(outs.map((o: any) => [o.shortcode, o.outlier_score, o.metric])));
  assert.equal(outs.find((o: any) => o.shortcode === 'personal_twoSC3').metric, 'views');
  assert.equal(outs.find((o: any) => o.shortcode === 'personal_twoSC3').product_type, 'REELS');
  const scans = (await api('GET', `/competitors/scans?niche_id=${nicheId}`)).json();
  assert.equal(scans[0].apify_runs, 2);
  assert.equal(Number(scans[0].apify_cost_usd), 0.1);
  assert.equal(scans[0].status, 'done');
  const s = (await api('GET', '/settings/apify')).json();
  assert.equal(s.spent_this_month_usd, 0.1);
});

test('discovery: finds pages by keyword and hashtag, filters by followers, then scans them', async () => {
  ap.state.search['couple finance'] = [
    { username: 'big_rival', followersCount: 120000, isBusinessAccount: true, private: false, fullName: 'Big Rival' },
    { username: 'tiny_page', followersCount: 120, private: false },
    { username: 'locked_page', followersCount: 50000, private: true },
    { username: 'rival_one', followersCount: 25000 }, // already tracked
    { username: 'moneydatesclub', followersCount: 1 }, // own account
    { username: 'too_big', followersCount: 9_000_000 },
  ];
  ap.state.hashtag['couplesmoney'] = [apost('tag_owner', 1), apost('tag_owner', 2), apost('another_tag', 1)];
  // tag_owner is a business account: follower count comes free from Business Discovery
  mock.state.bd['tag_owner'] = { profile: { id: '900003', username: 'tag_owner', followers_count: 15000, media_count: 5 }, media: media('to', 12, { 0: { view_count: 50000 } }) };
  mock.state.bd['big_rival'] = { profile: { id: '900002', username: 'big_rival', followers_count: 120000, media_count: 8 }, media: media('br', 8) };
  ap.state.profiles['another_tag'] = { username: 'another_tag', followersCount: 300, private: false, latestPosts: [] };

  // With discovery turned off, it explains and makes no Apify runs
  let r = await api('PATCH', `/competitors/niches/${nicheId}`, { keywords: ['couple finance'], hashtags: ['#CouplesMoney'], min_followers: 1000, max_followers: 1_000_000, target_count: 4 });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().hashtags, ['CouplesMoney']);
  let before = ap.runs.length;
  await api('POST', `/competitors/niches/${nicheId}/discover`);
  await drainJobs();
  assert.equal(ap.runs.length, before);
  let n = (await api('GET', `/competitors/niches/${nicheId}`)).json();
  assert.equal(n.discovery_status, 'error');
  assert.match(n.discovery_message, /turned off/);

  await api('PUT', '/settings/apify', { useForDiscovery: true });
  before = ap.runs.length;
  await api('POST', `/competitors/niches/${nicheId}/discover`);
  await drainJobs();
  n = (await api('GET', `/competitors/niches/${nicheId}`)).json();
  assert.equal(n.discovery_status, 'done', n.discovery_message);
  const runs = ap.runs.slice(before);
  assert.equal(runs[0]!.input.search, 'couple finance');
  assert.equal(runs[0]!.input.searchType, 'user');
  assert.deepEqual(runs[1]!.input.directUrls, ['https://www.instagram.com/explore/tags/couplesmoney/']);
  const names = (await api('GET', `/competitors/niches/${nicheId}/competitors`)).json().map((c: any) => c.username).sort();
  assert.deepEqual(names, ['big_rival', 'personal_two', 'rival_one', 'tag_owner']);
  assert.match(n.discovery_message, /tracking 4 of 4/);
  // The new pages were scanned right after discovery
  const tagOwner = (await api('GET', `/competitors/niches/${nicheId}/competitors`)).json().find((c: any) => c.username === 'tag_owner');
  assert.equal(tagOwner.data_source, 'official');
  assert.equal(tagOwner.source, 'apify_hashtag');
  assert.equal(tagOwner.outlier_count, 1);
  // Already at target: nothing to do
  before = ap.runs.length;
  await api('POST', `/competitors/niches/${nicheId}/discover`);
  await drainJobs();
  assert.equal(ap.runs.length, before);
});

test('Apify monthly budget stops new runs', async () => {
  await api('PUT', '/settings/apify', { monthlyBudgetUsd: 0.3, maxChargePerRunUsd: 0.25 }); // spent so far: 0.10 + discovery runs
  const r = await api('POST', '/competitors/niches', { name: 'Budget planners', target_count: 3, keywords: ['budget planner'] });
  const id = r.json().id;
  const before = ap.runs.length;
  await drainJobs();
  assert.equal(ap.runs.length, before);
  const n = (await api('GET', `/competitors/niches/${id}`)).json();
  assert.equal(n.discovery_status, 'error');
  assert.match(n.discovery_message, /monthly budget reached/);
  await api('PUT', '/settings/apify', { monthlyBudgetUsd: 5 });
  await api('DELETE', `/competitors/niches/${id}`);
});

test("Meta's rate limit: scan stops, keeps what it has and retries the rest in an hour", async () => {
  mock.state.bdCalls = 0;
  mock.state.bdRateLimitAfter = 3; // 4 pages, 1 call each (30 posts); the 4th is rate limited
  await api('POST', `/competitors/niches/${nicheId}/scan`);
  await drainJobs();
  const n = (await api('GET', `/competitors/niches/${nicheId}`)).json();
  assert.match(n.scan_message, /rate limit/);
  assert.equal(n.scan_status, 'queued');
  const [job] = await sql`SELECT * FROM jobs WHERE type = 'competitors.scan' AND status = 'pending'`;
  assert.ok(job, 'retry job queued');
  assert.ok(new Date(job.run_at).getTime() > Date.now() + 50 * 60_000);
  assert.equal(job.payload.onlyIds.length, 1);
  mock.state.bdRateLimitAfter = undefined;
  await sql`UPDATE jobs SET run_at = now() WHERE id = ${job.id}`;
  await drainJobs();
  let scans = (await api('GET', `/competitors/scans?niche_id=${nicheId}&limit=1`)).json();
  assert.equal(scans[0].trigger, 'retry');
  assert.equal(scans[0].status, 'done');
  // A manual scan while a retry waits replaces the retry and runs the full scan now
  mock.state.bdCalls = 0;
  mock.state.bdRateLimitAfter = 3;
  await api('POST', `/competitors/niches/${nicheId}/scan`);
  await drainJobs();
  mock.state.bdRateLimitAfter = undefined;
  await api('POST', `/competitors/niches/${nicheId}/scan`);
  const pend = await sql`SELECT * FROM jobs WHERE type = 'competitors.scan' AND status = 'pending'`;
  assert.equal(pend.length, 1);
  assert.equal(pend[0].payload.onlyIds, null);
  assert.ok(new Date(pend[0].run_at).getTime() <= Date.now() + 1000);
  await drainJobs();
  scans = (await api('GET', `/competitors/scans?niche_id=${nicheId}&limit=1`)).json();
  assert.equal(scans[0].trigger, 'manual');
  assert.equal(scans[0].profiles_checked, 4);
});

test('view_count not supported: falls back to engagement fields', async () => {
  mock.state.bdRejectViewCount = true;
  const before = mock.calls.length;
  await api('POST', `/competitors/niches/${nicheId}/scan`);
  await drainJobs();
  const n = (await api('GET', `/competitors/niches/${nicheId}`)).json();
  assert.equal(n.scan_status, 'done', n.scan_message);
  const later = mock.calls.slice(before).filter((c) => String(c.query.fields ?? '').startsWith('business_discovery'));
  assert.ok(later.some((c) => !c.query.fields!.includes('view_count')));
  mock.state.bdRejectViewCount = false;
});

test('schedule tick queues due scans and moves the next time forward', async () => {
  await sql`UPDATE competitor_niches SET next_scan_at = now() - interval '1 minute', scan_status = 'done' WHERE id = ${nicheId}`;
  const due = await C.tick();
  assert.equal(due, 1);
  const n = (await api('GET', `/competitors/niches/${nicheId}`)).json();
  assert.ok(new Date(n.next_scan_at).getTime() > Date.now());
  assert.equal(n.scan_status, 'queued');
  await drainJobs();
  const scans = (await api('GET', `/competitors/scans?niche_id=${nicheId}&limit=1`)).json();
  assert.equal(scans[0].trigger, 'schedule');
  // Inactive niches are not scheduled
  await api('PATCH', `/competitors/niches/${nicheId}`, { active: false });
  assert.equal((await api('GET', `/competitors/niches/${nicheId}`)).json().next_scan_at, null);
  assert.equal(await C.tick(), 0);
  await api('PATCH', `/competitors/niches/${nicheId}`, { active: true });
});

test('recurring jobs can queue their next run while running', async () => {
  const { enqueue, registerJob } = await import('../src/jobs.js');
  let runs = 0;
  registerJob('test.recurring', async () => {
    runs++;
    await enqueue('test.recurring', {}, { delayMs: 3600_000, dedupeKey: 'test.recurring' });
  });
  await enqueue('test.recurring', {}, { dedupeKey: 'test.recurring' });
  await enqueue('test.recurring', {}, { dedupeKey: 'test.recurring' }); // duplicate is ignored
  await drainJobs();
  assert.equal(runs, 1);
  const pending = await sql`SELECT * FROM jobs WHERE type = 'test.recurring' AND status = 'pending'`;
  assert.equal(pending.length, 1, 'next run is queued');
});

test('MCP tools for agents: niches, competitors, outlier links', async () => {
  const r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = r.json().result.tools.map((t: any) => t.name);
  for (const n of ['list_competitor_niches', 'create_competitor_niche', 'update_competitor_niche', 'list_competitors', 'add_competitors', 'remove_competitor', 'get_outlier_posts', 'scan_competitors_now', 'find_more_competitors', 'list_competitor_scans']) {
    assert.ok(names.includes(n), n);
  }
  let t = await tool('list_competitor_niches', {});
  assert.equal(t.data[0].name, 'Couples budgeting');
  t = await tool('list_competitors', { niche: 'couples budgeting' });
  assert.ok(t.data.some((c: any) => c.profile_url === 'https://www.instagram.com/rival_one/'));
  t = await tool('get_outlier_posts', { niche: 'Couples budgeting', sort: 'score', limit: 10 });
  assert.ok(t.data.length >= 3);
  assert.ok(t.data.every((p: any) => p.is_outlier && p.permalink.startsWith('https://www.instagram.com/')));
  t = await tool('get_outlier_posts', { competitor: 'rival_one', since_days: 3 });
  assert.deepEqual(t.data.map((p: any) => p.shortcode), ['r1new']);
  t = await tool('get_outlier_posts', { niche: 'no such niche' });
  assert.equal(t.isError, true);
  t = await tool('create_competitor_niche', { name: 'Meal prep', usernames: ['mealprep_pro'], discover: false, scan_days: [0, 3], scan_hour: 7 });
  assert.equal(t.isError, false, t.text);
  assert.deepEqual(t.data.scan_days, [0, 3]);
  t = await tool('add_competitors', { niche: 'Meal prep', usernames: ['@chef_two', 'mealprep_pro'], scan: false });
  assert.deepEqual(t.data.added, ['chef_two']);
  assert.deepEqual(t.data.existing, ['mealprep_pro']);
  t = await tool('remove_competitor', { niche: 'Meal prep', competitor: 'chef_two' });
  assert.equal(t.isError, false, t.text);
  t = await tool('list_competitor_scans', { niche: 'Couples budgeting', limit: 3 });
  assert.equal(t.data.scans.length, 3);
  assert.ok(!t.text.includes(ap.state.token));
  t = await tool('update_competitor_niche', { niche: 'Meal prep', target_count: 0 });
  assert.equal(t.isError, true);
});
