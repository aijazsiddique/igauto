import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { startMockGraph, MockGraph } from './mock-graph.js';
import { startMockYouTube, MockYouTube, MOCK_IDS } from './mock-youtube.js';

const UPLOADS = '/tmp/igauto-test-uploads-youtube';
let mock: MockGraph;
let yt: MockYouTube;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let apiKey = '';
let chId = '';
const { OWN, RIVAL, vid } = MOCK_IDS;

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
const ytCalls = (path: string, method?: string) => yt.calls.filter((c) => c.path === path && (!method || c.method === method));
const BACKGROUND = ['youtube.insights.tick', 'youtube.comments.poll', 'youtube.refresh_tokens', 'tiktok.insights.tick', 'tiktok.comments.poll', 'tiktok.refresh_tokens'];
async function runDue(prefix = 'youtube.') {
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type LIKE ${prefix + '%'} AND NOT (type = ANY(${BACKGROUND}))`;
  await drainJobs();
}
const videoUrl = () => `${yt.url}/files/video.mp4`;

before(async () => {
  await fs.rm(UPLOADS, { recursive: true, force: true });
  mock = await startMockGraph();
  yt = await startMockYouTube(0);
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.IG_OAUTH_BASE_URL = mock.url;
  process.env.IG_API_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.FB_OAUTH_BASE_URL = mock.url + '/fb';
  process.env.YOUTUBE_API_BASE_URL = yt.url + '/youtube/v3';
  process.env.YOUTUBE_UPLOAD_BASE_URL = yt.url + '/upload/youtube/v3';
  process.env.YOUTUBE_ANALYTICS_BASE_URL = yt.url + '/analytics/v2';
  process.env.GOOGLE_TOKEN_BASE_URL = yt.url;
  process.env.GOOGLE_AUTH_BASE_URL = 'https://accounts.google.com';
  process.env.YOUTUBE_UPLOAD_CHUNK_BYTES = String(256 * 1024);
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
  await import('../src/services/youtubePosts.js');
  await import('../src/services/youtubeInsights.js');
  await import('../src/services/youtubeComments.js');
  await import('../src/services/competitors.js');

  const r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'aijaz@example.com', password: 'a-very-long-password', name: 'Aijaz' } });
  assert.equal(r.statusCode, 200, r.body);
  cookie = String(r.headers['set-cookie']).split(';')[0]!;
  apiKey = (await api('POST', '/api-keys', { name: 'agent' })).json().key;
});

after(async () => {
  await app?.close();
  await sql?.end();
  await mock?.close();
  await yt?.close();
});

test('settings: wrong client id refused; saved settings show redirect URL and quota, never the secret', async () => {
  let r = await api('PUT', '/settings/youtube-app', { client_id: 'nope', client_secret: yt.state.clientSecret });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /apps\.googleusercontent\.com/);
  r = await api('PUT', '/settings/youtube-app', { client_id: yt.state.clientId, client_secret: yt.state.clientSecret, api_key: 'bad' });
  assert.equal(r.statusCode, 400);
  r = await api('PUT', '/settings/youtube-app', { client_id: yt.state.clientId, client_secret: yt.state.clientSecret });
  assert.equal(r.statusCode, 200, r.body);
  r = await api('GET', '/settings/youtube-app');
  const s = r.json();
  assert.equal(s.configured, true);
  assert.equal(s.redirect_uri, 'https://igauto.test/oauth/youtube/callback');
  assert.equal(s.javascript_origin, 'https://igauto.test');
  assert.equal(s.quota.uploads_limit, 100);
  assert.ok(!JSON.stringify(s).includes(yt.state.clientSecret));
});

test('connect: Google consent URL, callback stores the channel (tokens encrypted), wrong state refused', async () => {
  const start = await app.inject({ method: 'GET', url: '/oauth/youtube/start', headers: { cookie } });
  assert.equal(start.statusCode, 302);
  const loc = new URL(start.headers.location);
  assert.equal(loc.host, 'accounts.google.com');
  assert.equal(loc.searchParams.get('client_id'), yt.state.clientId);
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://igauto.test/oauth/youtube/callback');
  assert.equal(loc.searchParams.get('access_type'), 'offline');
  assert.match(loc.searchParams.get('scope')!, /youtube\.force-ssl/);
  assert.match(loc.searchParams.get('scope')!, /yt-analytics\.readonly/);
  const state = loc.searchParams.get('state')!;

  const bad = await app.inject({ method: 'GET', url: `/oauth/youtube/callback?code=good-code&state=wrong` });
  assert.match(new URLSearchParams(bad.headers.location.split('?')[1]).get('error')!, /expired or invalid/);

  const cb = await app.inject({ method: 'GET', url: `/oauth/youtube/callback?code=good-code&state=${state}` });
  assert.equal(cb.statusCode, 302);
  assert.match(cb.headers.location, /connected=Money/);
  const list = (await api('GET', '/youtube/channels')).json();
  assert.equal(list.length, 1);
  chId = list[0].id;
  assert.equal(list[0].channel_id, OWN);
  assert.equal(list[0].handle, 'moneydatesclub');
  assert.equal(list[0].subscriber_count, '1520');
  assert.equal(list[0].channel_url, 'https://www.youtube.com/@moneydatesclub');
  assert.equal(list[0].access_token_enc, undefined);
  const [row] = await sql`SELECT access_token_enc, refresh_token_enc FROM youtube_channels WHERE id = ${chId}`;
  assert.ok(!row.access_token_enc.includes('ya29'));
  assert.ok(row.refresh_token_enc);
});

test('insights sync: videos, Shorts from Analytics, daily metrics, audience; reach metric refused by YouTube is skipped', async () => {
  await runDue('youtube.insights.sync');
  const vids = await sql`SELECT video_id, content_type, avg_view_percentage, views FROM youtube_videos WHERE channel_id = ${chId} ORDER BY video_id`;
  assert.equal(vids.length, 2);
  assert.equal(vids.find((v: any) => v.video_id === vid(1)).content_type, 'SHORTS');
  assert.equal(vids.find((v: any) => v.video_id === vid(2)).content_type, 'VIDEO_ON_DEMAND');
  const ins = await tool('get_youtube_channel_insights', { days: 30 });
  assert.equal(ins.isError, false, ins.text);
  assert.equal(ins.data.daily.length, 5);
  assert.ok(ins.data.totals.views > 0);
  assert.ok(ins.data.by_content_type.SHORTS.views > 0);
  assert.equal(ins.data.audience.countries[0].country, 'US');
  assert.equal(ins.data.audience.reach, null);
  assert.match(ins.data.data_delay, /48-72 hours/);
  const list = await tool('list_youtube_video_insights', { type: 'shorts' });
  assert.equal(list.data.videos.length, 1);
  assert.equal(list.data.videos[0].is_short, true);
  assert.match(list.data.videos[0].url, /\/shorts\//);
  const one = await tool('get_youtube_video_insights', { video_id: vid(1) });
  assert.equal(one.isError, false, one.text);
  assert.equal(one.data.insights.retention.length, 3);
  assert.equal(one.data.insights.traffic_sources[0].source, 'SHORTS');
  // the Short is 30 hours old: hourly snapshots
  const snaps = await sql`SELECT count(*)::int AS n FROM youtube_video_snapshots`;
  assert.ok(snaps[0].n >= 2);
});

test('schedule a video for later: uploaded in chunks as private with publishAt, labels, thumbnail, playlist; goes public, then first comment', async () => {
  const when = new Date(Date.now() + 2 * 86400_000).toISOString();
  const r = await tool('schedule_youtube_video', {
    media_urls: [videoUrl()],
    title: 'Our money date routine',
    description: 'How we plan the week',
    tags: ['budgeting', 'money date'],
    made_for_kids: false,
    is_ai_generated: true,
    paid_promotion: false,
    thumbnail: `${yt.url}/files/thumb.jpg`,
    playlist_id: 'PLbudgeting0000000001',
    scheduled_at: when,
    first_comment: 'Get the free template: link in the description',
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.status, 'scheduled');
  assert.ok(r.data.notes.some((n: string) => /always goes public/.test(n)));
  await runDue();
  await runDue(); // thumbnail and playlist follow the upload
  const [post] = await sql`SELECT * FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(post.status, 'waiting', post.error);
  assert.ok(post.video_id);
  assert.equal(post.thumbnail_status, 'set');
  assert.equal(post.playlist_status, 'added');
  // upload: one session, several chunks of 256 KiB
  const start = ytCalls('/upload/youtube/v3/videos', 'POST');
  assert.equal(start.length, 1);
  assert.equal(start[0]!.body.status.privacyStatus, 'private');
  assert.equal(new Date(start[0]!.body.status.publishAt).toISOString(), new Date(when).toISOString());
  assert.equal(start[0]!.body.status.selfDeclaredMadeForKids, false);
  assert.equal(start[0]!.body.status.containsSyntheticMedia, true);
  assert.equal(start[0]!.body.paidProductPlacementDetails.hasPaidProductPlacement, false);
  assert.deepEqual(start[0]!.body.snippet.tags, ['budgeting', 'money date']);
  assert.equal(yt.calls.filter((c) => c.path.startsWith('/upload/session/')).length, 3); // 600 KB in 256 KiB chunks
  assert.equal(yt.state.thumbnails.get(post.video_id), 2004);
  assert.deepEqual(yt.state.playlists[0]!.items, [post.video_id]);
  assert.equal(post.first_comment_status, 'pending');
  assert.equal(ytCalls('/youtube/v3/commentThreads', 'POST').length, 0, 'no comment before it is public');

  // the scheduled time comes: YouTube makes it public
  yt.state.videos.get(post.video_id).status.privacyStatus = 'public';
  await sql`UPDATE jobs SET run_at = now() WHERE type = 'youtube.post.live'`;
  await runDue();
  const [after1] = await sql`SELECT * FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(after1.status, 'published');
  assert.equal(after1.first_comment_status, 'posted', after1.first_comment_error);
  const c = ytCalls('/youtube/v3/commentThreads', 'POST');
  assert.equal(c.length, 1);
  assert.equal(c[0]!.body.snippet.topLevelComment.snippet.textOriginal, 'Get the free template: link in the description');
});

test('post now as unlisted; YouTube refusing the paid-promotion part falls back; quota counted', async () => {
  yt.state.refusePaidPart = true;
  const r = await api('POST', '/youtube/posts', { channel_id: chId, media_urls: [videoUrl()], title: 'Quick tip', privacy: 'unlisted', made_for_kids: false, format: 'short' });
  assert.equal(r.statusCode, 200, r.body);
  await runDue();
  yt.state.refusePaidPart = false;
  const [post] = await sql`SELECT * FROM youtube_posts WHERE id = ${r.json().id}`;
  assert.equal(post.status, 'published', post.error);
  assert.match(post.video_url, /\/shorts\//);
  const lastStart = ytCalls('/upload/youtube/v3/videos', 'POST').pop()!;
  assert.equal(lastStart.query.get('part'), 'snippet,status');
  assert.equal(lastStart.body.status.privacyStatus, 'unlisted');
  assert.equal(lastStart.body.status.publishAt, undefined);
  const q = await tool('get_youtube_quota', {});
  assert.ok(q.data.uploads_used >= 3);
  assert.ok(q.data.shared_units_used >= 100);
});

test('made_for_kids is required; private video can not get a first comment; < in title refused', async () => {
  let r = await api('POST', '/youtube/posts', { channel_id: chId, media_urls: [videoUrl()], title: 'x' });
  assert.equal(r.statusCode, 400);
  r = await api('POST', '/youtube/posts', { channel_id: chId, media_urls: [videoUrl()], title: 'x', made_for_kids: false, privacy: 'private', first_comment: 'hi' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /private video/);
  r = await api('POST', '/youtube/posts', { channel_id: chId, media_urls: [videoUrl()], title: 'a <b>', made_for_kids: false });
  assert.equal(r.statusCode, 400);
});

test('upload breaks off mid-way: paused, then continues from the last byte with the same session (no second upload)', async () => {
  const sessionsBefore = ytCalls('/upload/youtube/v3/videos', 'POST').length;
  const r = await tool('schedule_youtube_video', { media_urls: [videoUrl()], title: 'Resume test', made_for_kids: false });
  yt.state.failNextChunk = 1;
  let chunkCalls = 0;
  // first run: chunk 1 ok? no: the first chunk fails -> paused
  await drainJobs();
  let [post] = await sql`SELECT * FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(post.status, 'scheduled');
  assert.match(post.error, /Upload paused/);
  assert.ok(post.upload_url);
  chunkCalls = yt.calls.filter((c) => c.path.startsWith('/upload/session/')).length;
  await runDue();
  [post] = await sql`SELECT * FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(post.status, 'published', post.error);
  assert.equal(ytCalls('/upload/youtube/v3/videos', 'POST').length, sessionsBefore + 1, 'one upload session only');
  assert.ok(yt.calls.filter((c) => c.path.startsWith('/upload/session/')).length > chunkCalls);
});

test('YouTube rejects the processed video: post fails with the reason in plain words', async () => {
  yt.state.nextUploadStatus = 'rejected';
  const r = await tool('schedule_youtube_video', { media_urls: [videoUrl()], title: 'Dupe', made_for_kids: false });
  await runDue();
  await sql`UPDATE jobs SET run_at = now() WHERE type = 'youtube.post.check'`;
  await runDue();
  yt.state.nextUploadStatus = 'processed';
  const [post] = await sql`SELECT status, error FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(post.status, 'failed');
  assert.match(post.error, /duplicate/);
});

test('change and cancel a video waiting on YouTube: update keeps category, cancel removes publishAt and leaves it private', async () => {
  const when = new Date(Date.now() + 3 * 86400_000).toISOString();
  const r = await tool('schedule_youtube_video', { media_urls: [videoUrl()], title: 'Later', made_for_kids: false, scheduled_at: when, category_id: '27' });
  await runDue();
  let [post] = await sql`SELECT * FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(post.status, 'waiting');
  const later = new Date(Date.now() + 4 * 86400_000).toISOString();
  const u = await tool('update_youtube_post', { post_id: post.id, title: 'Later (new title)', scheduled_at: later });
  assert.equal(u.isError, false, u.text);
  const put = ytCalls('/youtube/v3/videos', 'PUT').pop()!;
  assert.equal(put.body.snippet.title, 'Later (new title)');
  assert.equal(put.body.snippet.categoryId, '27');
  assert.equal(new Date(put.body.status.publishAt).toISOString(), new Date(later).toISOString());
  const c = await tool('cancel_youtube_post', { post_id: post.id });
  assert.equal(c.isError, false, c.text);
  assert.match(c.data.note, /private/);
  const v = yt.state.videos.get(post.video_id);
  assert.equal(v.status.privacyStatus, 'private');
  assert.equal(v.status.publishAt, undefined);
  [post] = await sql`SELECT status FROM youtube_posts WHERE id = ${r.data.id}`;
  assert.equal(post.status, 'cancelled');
});

test('comments: channel poll, keyword auto-reply once per person, held comments, moderation and budget', async () => {
  // rule made before the comment below
  const rule = await tool('create_youtube_auto_reply', { name: 'Template', keywords: ['plan'], replies: ['Hi {name}! Template is in the description', 'Here you go {name}, check the description'] });
  assert.equal(rule.isError, false, rule.text);
  await sql`UPDATE youtube_automations SET created_at = now() - interval '1 hour'`;
  const spam = await tool('create_youtube_auto_reply', { name: 'Spam filter', keywords: ['crypto'], moderation: 'hide_and_ban' });
  assert.equal(spam.isError, false, spam.text);
  await sql`UPDATE youtube_automations SET created_at = now() - interval '1 hour'`;
  // a second comment from the same person and a spam one
  const t = (id: string, text: string, author: string) => ({ id, snippet: { videoId: vid(1), totalReplyCount: 0, topLevelComment: { id, snippet: { videoId: vid(1), textOriginal: text, authorDisplayName: `@${author}`, authorChannelId: { value: `UC${author.padEnd(22, '0')}` }, publishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } } });
  yt.state.threads.set(vid(1), [t('UgxBBBBBBBBBBBBBBBBBBB2', 'plan please again', 'sarasaves'), t('UgxCCCCCCCCCCCCCCCCCCC3', 'Earn crypto fast!!', 'spammer'), ...yt.state.threads.get(vid(1))!]);
  // the sara comment from the mock's first thread uses another channel id, so make both the same person
  yt.state.threads.get(vid(1))![0]!.snippet.topLevelComment.snippet.authorChannelId.value = 'UCsara000000000000000001';
  yt.state.held = [{ id: 'UgxHELDHELDHELDHELDHEL4', snippet: { videoId: vid(2), topLevelComment: { id: 'UgxHELDHELDHELDHELDHEL4', snippet: { videoId: vid(2), textOriginal: 'plan link?', authorDisplayName: '@held', authorChannelId: { value: 'UCheld00000000000000000' }, publishedAt: new Date().toISOString() } } } }];
  const chk = await tool('list_youtube_comments', { check: true });
  assert.equal(chk.isError, false, chk.text);
  const replies = ytCalls('/youtube/v3/comments', 'POST');
  assert.equal(replies.length, 1, 'one reply: same person twice, held comment gets none');
  assert.match(replies[0]!.body.snippet.textOriginal, /sarasaves|Template|check the description/);
  assert.equal(yt.state.moderation.length, 1);
  assert.deepEqual(yt.state.moderation[0], { ids: 'UgxCCCCCCCCCCCCCCCCCCC3', status: 'rejected', ban: true });
  // pausing a rule changes nothing else
  const paused = await tool('update_youtube_auto_reply', { id: rule.data.id, active: false });
  assert.equal(paused.isError, false, paused.text);
  assert.deepEqual(paused.data.keywords, ['plan']);
  assert.equal(paused.data.match_type, 'contains');
  await tool('update_youtube_auto_reply', { id: rule.data.id, active: true });
  const held = await tool('list_youtube_comments', { moderation: 'heldForReview' });
  assert.equal(held.data.length, 1);
  // reply to a held comment is refused; approve first
  let rr = await tool('reply_to_youtube_comment', { comment_id: 'UgxHELDHELDHELDHELDHEL4', text: 'hi' });
  assert.equal(rr.isError, true);
  assert.match(rr.text, /Approve it first/);
  rr = await tool('moderate_youtube_comment', { comment_id: 'UgxHELDHELDHELDHELDHEL4', action: 'approve' });
  assert.equal(rr.isError, false, rr.text);
  assert.equal(yt.state.moderation.pop()!.status, 'published');
  // a reply to a reply goes under the top-level comment
  await sql`INSERT INTO youtube_comments (channel_id, comment_id, video_id, parent_id, text) VALUES (${chId}, 'UgxAAAAAAAAAAAAAAAAAAA1.childreply1', ${vid(1)}, 'UgxAAAAAAAAAAAAAAAAAAA1', 'thanks')`;
  rr = await tool('reply_to_youtube_comment', { comment_id: 'UgxAAAAAAAAAAAAAAAAAAA1.childreply1', text: 'You are welcome' });
  assert.equal(rr.isError, false, rr.text);
  assert.equal(ytCalls('/youtube/v3/comments', 'POST').pop()!.body.snippet.parentId, 'UgxAAAAAAAAAAAAAAAAAAA1');
  // deleting someone else's comment is refused
  const del = await tool('moderate_youtube_comment', { comment_id: 'UgxBBBBBBBBBBBBBBBBBBB2', action: 'delete' });
  assert.equal(del.isError, true);
  // budget reached: the next matching comment is skipped, not answered
  await sql`UPDATE youtube_quota SET units = 9990 WHERE bucket = 'shared'`;
  yt.state.threads.set(vid(2), [t('UgxDDDDDDDDDDDDDDDDDDD5', 'PLAN?', 'newperson')]);
  await tool('list_youtube_comments', { check: true });
  const [run] = await sql`SELECT status, error FROM youtube_automation_runs WHERE comment_id = 'UgxDDDDDDDDDDDDDDDDDDD5'`;
  assert.equal(run.status, 'skipped');
  assert.match(run.error, /budget/);
  await sql`UPDATE youtube_quota SET units = 0`;
});

test('competitors: YouTube niche by @handle and channel link, official API scan, outliers scored per format (Shorts vs videos)', async () => {
  const n = await tool('create_competitor_niche', { name: 'couples money yt', platform: 'youtube', usernames: ['@RivalMoney', 'https://www.youtube.com/channel/UCrivalTwo0000000000000c', 'not a channel!!'], discover: false, posts_per_scan: 20, min_followers: 1000 });
  assert.equal(n.isError, false, n.text);
  const comps = await tool('list_competitors', { niche: 'couples money yt' });
  assert.equal(comps.data.length, 2);
  assert.ok(comps.data.some((c: any) => c.profile_url === 'https://www.youtube.com/@rivalmoney'));
  assert.ok(comps.data.some((c: any) => c.profile_url === 'https://www.youtube.com/channel/UCrivalTwo0000000000000c'));
  const s = await tool('scan_competitors_now', { niche: 'couples money yt' });
  assert.equal(s.isError, false, s.text);
  await drainJobs();
  const out = await tool('get_outlier_posts', { niche: 'couples money yt' });
  assert.equal(out.isError, false, out.text);
  const ids = out.data.map((p: any) => p.permalink);
  assert.ok(ids.includes(`https://www.youtube.com/shorts/${vid(102)}`), JSON.stringify(ids));
  assert.ok(ids.includes(`https://www.youtube.com/watch?v=${vid(103)}`), 'long-video outlier found against the long-video median');
  assert.equal(out.data.length, 2);
  const [c] = await sql`SELECT followers_count, ig_user_id, data_source FROM competitors WHERE lower(username) = 'rivalmoney'`;
  assert.equal(c.followers_count, 52000);
  assert.equal(c.ig_user_id, RIVAL);
  assert.equal(c.data_source, 'official');
  // discovery with search.list skips the own channel and known ones
  await tool('update_competitor_niche', { niche: 'couples money yt', target_count: 5 });
  const d = await tool('find_more_competitors', { niche: 'couples money yt' });
  assert.equal(d.isError, false, d.text);
  await drainJobs();
  const [nn] = await sql`SELECT discovery_message FROM competitor_niches WHERE name = 'couples money yt'`;
  assert.match(nn.discovery_message, /YouTube channels/);
  assert.ok(ytCalls('/youtube/v3/search').length >= 1);
});

test('a revoked Google login marks the channel and explains what to do', async () => {
  yt.state.expireAllTokens = true;
  yt.state.revokeRefresh = true;
  const r = await tool('sync_youtube_channel', {});
  assert.equal(r.isError, true);
  const [c] = await sql`SELECT status, status_message FROM youtube_channels WHERE id = ${chId}`;
  assert.equal(c.status, 'token_expired');
  assert.match(c.status_message, /Reconnect|7 days/);
  yt.state.expireAllTokens = false;
  yt.state.revokeRefresh = false;
});

test('privacy page names YouTube API Services, the YouTube terms and the Google privacy policy', async () => {
  const r = await app.inject({ method: 'GET', url: '/privacy' });
  assert.match(r.body, /YouTube API Services/);
  assert.match(r.body, /youtube\.com\/t\/terms/);
  assert.match(r.body, /policies\.google\.com\/privacy/);
});
