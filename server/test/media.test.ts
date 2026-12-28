import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { startMockGraph, MockGraph } from './mock-graph.js';

let mock: MockGraph;
let app: any;
let sql: any;
let drainJobs: () => Promise<void>;
let cookie = '';
let apiKey = '';
let accountId = '';
const APP_SECRET = 'abcdef0123456789abcdef0123456789';
const UPLOADS = '/tmp/igauto-test-uploads-media';
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'igauto-media-fix-'));
let fileServer: http.Server;
let fileBase = '';
const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version']);
    return true;
  } catch {
    return false;
  }
})();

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
const ff = (...args: string[]) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args]);
const fix = (n: string) => path.join(FIX, n);
const b64 = (n: string) => fs.readFileSync(fix(n)).toString('base64');

/** Run queued jobs (import, prepare) */
async function settle() {
  for (let i = 0; i < 5; i++) await drainJobs();
}

before(async () => {
  if (hasFfmpeg) {
    ff('-f', 'lavfi', '-i', 'color=c=red@0.5:s=1080x1350,format=rgba', '-frames:v', '1', fix('photo.png'));
    ff('-f', 'lavfi', '-i', 'testsrc=s=1080x1080', '-frames:v', '1', fix('square.jpg'));
    ff('-f', 'lavfi', '-i', 'testsrc=s=2000x500', '-frames:v', '1', fix('wide.jpg'));
    // 4 s vertical reel, MOV with the moov atom at the end (ffmpeg's default)
    ff('-f', 'lavfi', '-i', 'testsrc=s=720x1280:r=30:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', fix('reel.mov'));
    ff('-f', 'lavfi', '-i', 'testsrc=s=720x1280:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fix('short.mp4'));
    // wrong codec (MPEG-4 part 2) and 15 fps: must be re-encoded
    ff('-f', 'lavfi', '-i', 'testsrc=s=640x1136:r=15:d=4', '-c:v', 'mpeg4', fix('old.mp4'));
  }
  fs.writeFileSync(fix('page.html'), '<!DOCTYPE html><html><head><title>Drive</title></head><body>Sign in</body></html>');
  fileServer = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').slice(1).split('?')[0]!);
    if (name === 'redirect') {
      res.writeHead(302, { location: `${fileBase}/square.jpg` });
      return res.end();
    }
    const p = fix(name);
    if (!name || name.includes('/') || !fs.existsSync(p)) {
      res.writeHead(404);
      return res.end('nope');
    }
    res.writeHead(200, { 'content-type': name.endsWith('.html') ? 'text/html' : 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` });
    fs.createReadStream(p).pipe(res);
  });
  await new Promise<void>((r) => fileServer.listen(0, '127.0.0.1', () => r()));
  fileBase = `http://127.0.0.1:${(fileServer.address() as any).port}`;

  mock = await startMockGraph();
  process.env.DATABASE_URL = 'postgres://igauto:igauto@localhost:5432/igauto_test';
  process.env.GRAPH_BASE_URL = mock.url;
  process.env.IG_OAUTH_BASE_URL = mock.url;
  process.env.IG_API_BASE_URL = mock.url;
  process.env.FB_GRAPH_BASE_URL = mock.url + '/fb';
  process.env.FB_OAUTH_BASE_URL = mock.url + '/fb';
  process.env.PUBLIC_URL = 'https://igauto.test';
  process.env.LOG_LEVEL = 'error';
  process.env.UPLOAD_DIR = UPLOADS;
  process.env.ALLOW_PRIVATE_WEBHOOKS = 'true'; // lets the import reach the local file server
  process.env.MEDIA_MIN_FREE_MB = '1';
  fs.rmSync(UPLOADS, { recursive: true, force: true });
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
  await import('../src/services/postMedia.js');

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
  fileServer?.close();
  fs.rmSync(FIX, { recursive: true, force: true });
});

test('share links: Google Drive ids, folder and Docs links, Dropbox, virus-scan page form', async () => {
  const p = await import('../src/services/mediaPrep.js');
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  for (const u of [
    `https://drive.google.com/file/d/${id}/view?usp=sharing`,
    `https://drive.google.com/file/d/${id}/view?usp=drive_link`,
    `https://drive.google.com/file/u/1/d/${id}/view`,
    `https://drive.google.com/open?id=${id}`,
    `https://drive.google.com/uc?export=download&id=${id}`,
    `https://drive.usercontent.google.com/download?id=${id}&export=download`,
  ]) {
    const r = p.resolveShareLink(u);
    assert.equal(r.kind, 'gdrive', u);
    assert.equal(r.url, `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, u);
  }
  assert.throws(() => p.resolveShareLink('https://drive.google.com/drive/folders/1xyzxyzxyzxyz'), /folder link/);
  assert.throws(() => p.resolveShareLink('https://docs.google.com/document/d/1xyzxyzxyzxyz/edit'), /Docs/);
  assert.equal(p.resolveShareLink('https://www.dropbox.com/scl/fi/abc/reel.mp4?rlkey=x&dl=0').url, 'https://www.dropbox.com/scl/fi/abc/reel.mp4?rlkey=x&dl=1');
  assert.equal(p.resolveShareLink('https://cdn.example.com/a.mp4').kind, 'direct');
  assert.ok(p.needsImport(`https://drive.google.com/file/d/${id}/view`));
  assert.ok(!p.needsImport('https://cdn.example.com/a.mp4'));
  const html = `<form id="download-form" action="https://drive.usercontent.google.com/download" method="get"><input type="hidden" name="id" value="${id}"><input type="hidden" name="export" value="download"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="abc-123"></form>`;
  const next = new URL(p.driveConfirmUrl(html)!);
  assert.equal(next.hostname, 'drive.usercontent.google.com');
  assert.equal(next.searchParams.get('uuid'), 'abc-123');
  assert.equal(next.searchParams.get('confirm'), 't');
  assert.equal(p.driveConfirmUrl(html.replace('https://drive.usercontent.google.com', 'https://evil.example')), null, 'form must stay on google.com');
  assert.equal(p.sniffMime(Buffer.from('  <!DOCTYPE html><html>')), 'text/html');
});

test('MCP lists the media tools; schedule_post takes media_ids', async () => {
  const r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = r.json().result.tools;
  const names = tools.map((t: any) => t.name);
  for (const n of ['upload_media', 'create_upload_link', 'import_media_from_url', 'get_uploaded_media', 'list_uploaded_media', 'delete_uploaded_media']) assert.ok(names.includes(n), n);
  const sp = tools.find((t: any) => t.name === 'schedule_post');
  assert.ok(sp.inputSchema.properties.media_ids);
  assert.match(sp.description, /Google Drive/);
});

test('upload_media (base64): PNG becomes a JPEG on white, ready for a photo post', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const up = await tool('upload_media', { filename: 'photo.png', content_base64: `data:image/png;base64,${b64('photo.png')}` });
  assert.ok(!up.isError, up.text);
  assert.equal(up.data.status, 'processing');
  await settle();
  const m = (await tool('get_uploaded_media', { media_id: up.data.id })).data;
  assert.equal(m.status, 'ready', JSON.stringify(m));
  assert.equal(m.mime, 'image/jpeg');
  assert.match(m.url, /^https:\/\/igauto\.test\/media\/[0-9a-f-]+\.jpg$/);
  assert.equal(m.width, 1080);
  assert.equal(m.height, 1350);
  assert.equal(m.fits.photo_post, true);
  assert.match(m.changes.join(' '), /PNG to JPEG/);
  // served publicly from /media (what Instagram downloads), and the pixels are on white, not black
  const name = m.url.split('/').pop();
  const served = await app.inject({ method: 'GET', url: `/media/${name}` });
  assert.equal(served.statusCode, 200);
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(UPLOADS, name), '-vf', 'crop=2:2:0:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  assert.ok(rgb[0]! > 200 && rgb[1]! > 90 && rgb[1]! < 170, `blended with white: ${[...rgb]}`);
  // the temp folder is never served
  assert.notEqual((await app.inject({ method: 'GET', url: '/media/.tmp/x' })).statusCode, 200);
});

test('chunked base64 upload with offsets, then a reel: MOV repackaged as MP4 with moov first', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const buf = fs.readFileSync(fix('reel.mov'));
  const { moovAtStart } = await import('../src/services/mediaPrep.js');
  assert.equal(await moovAtStart(fix('reel.mov')), false, 'fixture has moov at the end');
  const a = buf.subarray(0, 20_000);
  const b = buf.subarray(20_000, 40_000);
  const c = buf.subarray(40_000);
  const first = await tool('upload_media', { filename: 'reel.mov', content_base64: a.toString('base64'), final: false });
  assert.ok(!first.isError, first.text);
  assert.equal(first.data.next_offset, 20_000);
  const wrong = await tool('upload_media', { filename: 'reel.mov', content_base64: b.toString('base64'), upload_id: first.data.upload_id, offset: 0, final: false });
  assert.ok(wrong.isError);
  assert.match(wrong.text, /offset 20000/);
  const second = await tool('upload_media', { filename: 'reel.mov', content_base64: b.toString('base64'), upload_id: first.data.upload_id, offset: 20_000, final: false });
  assert.equal(second.data.next_offset, 40_000);
  const last = await tool('upload_media', { filename: 'reel.mov', content_base64: c.toString('base64'), upload_id: first.data.upload_id, offset: 40_000 });
  assert.ok(!last.isError, last.text);
  await settle();
  const m = (await tool('get_uploaded_media', { media_id: last.data.id })).data;
  assert.equal(m.status, 'ready', JSON.stringify(m));
  assert.equal(m.mime, 'video/mp4');
  assert.ok(m.duration_s >= 3.9 && m.duration_s <= 4.2, String(m.duration_s));
  assert.equal(m.fits.reel, true);
  assert.match(m.changes.join(' '), /MOV as MP4/);
  const stored = path.join(UPLOADS, m.url.split('/').pop());
  assert.equal(await moovAtStart(stored), true, 'moov moved to the front');
  const again = await tool('upload_media', { filename: 'reel.mov', content_base64: c.toString('base64'), upload_id: first.data.upload_id });
  assert.ok(again.isError, 'finished upload takes no more chunks');

  // schedule the reel with the media id, publish, read back the URL Instagram got
  mock.reset();
  const post = await tool('schedule_post', { account: '@demo_shop', post_type: 'reel', media_ids: [m.id], caption: 'uploaded through MCP' });
  assert.ok(!post.isError, post.text);
  assert.deepEqual(post.data.media_ids, [m.id]);
  await settle();
  const [row] = await sql`SELECT * FROM scheduled_posts WHERE id = ${post.data.id}`;
  assert.equal(row.status, 'published', row.error);
  const create = mock.calls.find((x) => x.path.endsWith('/media') && x.method === 'POST');
  assert.equal(create!.query.video_url, m.url);
  assert.equal(create!.query.media_type, 'REELS');
});

test('Instagram rules: short reel, wrong aspect photo, video as photo are refused with clear words', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const short = await tool('upload_media', { filename: 'short.mp4', content_base64: b64('short.mp4') });
  const wide = await tool('upload_media', { filename: 'wide.jpg', content_base64: b64('wide.jpg') });
  await settle();
  let r = await tool('schedule_post', { account: '@demo_shop', post_type: 'reel', media_ids: [short.data.id] });
  assert.ok(r.isError);
  assert.match(r.text, /at least 3 seconds/);
  r = await tool('schedule_post', { account: '@demo_shop', post_type: 'image', media_ids: [wide.data.id] });
  assert.ok(r.isError);
  assert.match(r.text, /4:5/);
  r = await tool('schedule_post', { account: '@demo_shop', post_type: 'image', media_ids: [short.data.id] });
  assert.ok(r.isError);
  assert.match(r.text, /needs an image/);
  // a story photo has no aspect rule
  r = await tool('schedule_post', { account: '@demo_shop', post_type: 'story_image', media_ids: [wide.data.id], scheduled_at: '2031-01-01T10:00:00+03:00' });
  assert.ok(!r.isError, r.text);
  await tool('cancel_scheduled_post', { post_id: r.data.id });
});

test('wrong codec and frame rate get re-encoded to H.264 at 30 fps', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const up = await tool('upload_media', { filename: 'old.mp4', content_base64: b64('old.mp4') });
  await settle();
  const m = (await tool('get_uploaded_media', { media_id: up.data.id })).data;
  assert.equal(m.status, 'ready', JSON.stringify(m));
  assert.match(m.changes.join(' '), /re-encoded to H\.264/);
  const [row] = await sql`SELECT probe FROM media_files WHERE id = ${m.id}`;
  assert.equal(row.probe.video_codec, 'h264');
  assert.equal(row.probe.fps, 30);
  assert.equal(row.probe.pix_fmt, 'yuv420p');
});

test('upload link: PUT the raw file once, status by GET, second use refused', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const link = (await tool('create_upload_link', { filename: 'square.jpg' })).data;
  assert.match(link.upload_url, /^https:\/\/igauto\.test\/upload\/[A-Za-z0-9_-]{40,}$/);
  assert.match(link.curl, /curl -T/);
  const p = new URL(link.upload_url).pathname;
  let r = await app.inject({ method: 'GET', url: p });
  assert.equal(r.json().status, 'waiting_for_file');
  r = await app.inject({ method: 'PUT', url: p, payload: fs.readFileSync(fix('square.jpg')), headers: { 'content-type': 'image/jpeg' } });
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().id;
  await settle();
  r = await app.inject({ method: 'GET', url: p });
  assert.equal(r.json().status, 'ready');
  assert.equal(r.json().id, id);
  r = await app.inject({ method: 'PUT', url: p, payload: fs.readFileSync(fix('square.jpg')), headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(r.statusCode, 410);
  // bodies bigger than the normal 2 MB limit are fine on upload links (and JSON is not parsed)
  const big = (await tool('create_upload_link', { filename: 'x.bin' })).data;
  r = await app.inject({ method: 'PUT', url: new URL(big.upload_url).pathname, payload: Buffer.concat([Buffer.from('{"a":1}'), Buffer.alloc(3 * 1024 * 1024)]), headers: { 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 415, 'not a media file');
  assert.equal((await app.inject({ method: 'PUT', url: '/upload/not-a-real-token-but-long-enough-000000', payload: 'x' })).statusCode, 404);
});

test('import from a link: direct file, redirect, web page refused, schedule_post with a link that needs importing', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  let r = await tool('import_media_from_url', { url: `${fileBase}/redirect`, wait_seconds: 0 });
  assert.ok(!r.isError, r.text);
  assert.equal(r.data.status, 'downloading');
  await settle();
  let m = (await tool('get_uploaded_media', { media_id: r.data.id })).data;
  assert.equal(m.status, 'ready', JSON.stringify(m));
  assert.equal(m.filename, 'square.jpg');
  assert.equal(m.source, 'url');

  r = await tool('import_media_from_url', { url: `${fileBase}/page.html`, wait_seconds: 0 });
  await settle();
  m = (await tool('get_uploaded_media', { media_id: r.data.id })).data;
  assert.equal(m.status, 'error');
  assert.match(m.error, /web page, not the file/);
  r = await tool('import_media_from_url', { url: `${fileBase}/missing.mp4`, wait_seconds: 0 });
  await settle();
  m = (await tool('get_uploaded_media', { media_id: r.data.id })).data;
  assert.match(m.error, /HTTP 404/);

  // plain outside URLs are passed to Instagram as before
  r = await tool('schedule_post', { account: '@demo_shop', post_type: 'image', media_urls: ['https://cdn.example.com/a.jpg'], scheduled_at: '2031-01-01T10:00:00+03:00' });
  assert.ok(!r.isError, r.text);
  assert.equal(r.data.media_ids, null);
  await tool('cancel_scheduled_post', { post_id: r.data.id });
  // a folder link is refused right away
  r = await tool('schedule_post', { account: '@demo_shop', post_type: 'image', media_urls: ['https://drive.google.com/drive/folders/1abcdefghijklmnop'] });
  assert.ok(r.isError);
  assert.match(r.text, /folder link/);
});

test('a post waits for media still processing, then publishes with the final URL', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const up = await tool('upload_media', { filename: 'reel.mov', content_base64: b64('reel.mov') });
  assert.equal(up.data.status, 'processing');
  mock.reset();
  const post = await tool('schedule_post', { account: '@demo_shop', post_type: 'reel', media_ids: [up.data.id] });
  assert.ok(!post.isError, post.text);
  assert.match(post.data.media_urls[0], /\/media\/pending\//);
  // run only the publish job first: it must wait, not fail
  const { drainJobs: d } = await import('../src/jobs.js');
  await sql`UPDATE jobs SET run_at = now() + interval '1 hour' WHERE type = 'media.prepare' AND status = 'pending'`;
  await d();
  let [row] = await sql`SELECT * FROM scheduled_posts WHERE id = ${post.data.id}`;
  assert.equal(row.status, 'scheduled');
  assert.equal(row.attempts, 0);
  assert.equal(mock.calls.filter((x) => x.path.endsWith('/media') && x.method === 'POST').length, 0);
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type IN ('media.prepare', 'post.publish')`;
  await settle();
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type = 'post.publish'`;
  await settle();
  [row] = await sql`SELECT * FROM scheduled_posts WHERE id = ${post.data.id}`;
  assert.equal(row.status, 'published', row.error);
  assert.match(row.media_urls[0], /^https:\/\/igauto\.test\/media\/[0-9a-f-]+\.mp4$/);
});

test('media that fails processing makes the post fail at once with the reason', async () => {
  const bad = await tool('upload_media', { filename: 'broken.mp4', content_base64: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(5000, 7)]).toString('base64') });
  assert.ok(!bad.isError, bad.text);
  const post = await tool('schedule_post', { account: '@demo_shop', post_type: 'reel', media_ids: [bad.data.id] });
  assert.ok(!post.isError, post.text);
  await settle();
  await sql`UPDATE jobs SET run_at = now() WHERE status = 'pending' AND type = 'post.publish'`;
  await settle();
  const [row] = await sql`SELECT * FROM scheduled_posts WHERE id = ${post.data.id}`;
  assert.equal(row.status, 'failed');
  assert.match(row.error, /Media 1/);
  // unknown bytes are refused at upload
  const junk = await tool('upload_media', { filename: 'x.bin', content_base64: Buffer.from('hello world, not media').toString('base64') });
  assert.ok(junk.isError);
  assert.match(junk.text, /Unsupported file type/);
  const big = await tool('upload_media', { filename: 'big.mp4', content_base64: Buffer.alloc(9 * 1024 * 1024).toString('base64') });
  assert.ok(big.isError);
  assert.match(big.text, /8 MB/);
});

test('delete: refused while a post uses it; cleanup removes media after publishing or when unused, keeps keep=true', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const used = await tool('upload_media', { filename: 'square.jpg', content_base64: b64('square.jpg') });
  const unused = await tool('upload_media', { filename: 'square.jpg', content_base64: b64('square.jpg') });
  const kept = await tool('upload_media', { filename: 'square.jpg', content_base64: b64('square.jpg'), keep: true });
  await settle();
  const post = await tool('schedule_post', { account: '@demo_shop', post_type: 'image', media_ids: [used.data.id], scheduled_at: '2031-01-01T10:00:00+03:00' });
  assert.ok(!post.isError, post.text);
  let r = await tool('delete_uploaded_media', { media_id: used.data.id });
  assert.ok(r.isError);
  assert.match(r.text, /scheduled post/);
  // pretend: the post was published 2 days ago, everything was uploaded 10 days ago
  await sql`UPDATE scheduled_posts SET status = 'published', updated_at = now() - interval '2 days' WHERE id = ${post.data.id}`;
  const usedFile = (await tool('get_uploaded_media', { media_id: used.data.id })).data.url.split('/').pop();
  await sql`UPDATE media_files SET created_at = now() - interval '10 days' WHERE id IN (${unused.data.id}, ${kept.data.id})`;
  const { enqueue } = await import('../src/jobs.js');
  await enqueue('media.cleanup', {}, { dedupeKey: 'media.cleanup' });
  await drainJobs();
  assert.ok((await tool('get_uploaded_media', { media_id: used.data.id })).isError, 'published media removed');
  assert.ok(!fs.existsSync(path.join(UPLOADS, usedFile)), 'file removed from disk');
  assert.ok((await tool('get_uploaded_media', { media_id: unused.data.id })).isError, 'unused media removed after 7 days');
  assert.equal((await tool('get_uploaded_media', { media_id: kept.data.id })).data.status, 'ready', 'keep=true stays');
  // a recently published post keeps its media for a day
  const fresh = await tool('upload_media', { filename: 'square.jpg', content_base64: b64('square.jpg') });
  await settle();
  const p2 = await tool('schedule_post', { account: '@demo_shop', post_type: 'image', media_ids: [fresh.data.id], scheduled_at: '2031-01-01T10:00:00+03:00' });
  await sql`UPDATE scheduled_posts SET status = 'published', updated_at = now() WHERE id = ${p2.data.id}`;
  await sql`UPDATE jobs SET run_at = now() WHERE type = 'media.cleanup' AND status = 'pending'`;
  await drainJobs();
  assert.equal((await tool('get_uploaded_media', { media_id: fresh.data.id })).data.status, 'ready');
  r = await tool('delete_uploaded_media', { media_id: kept.data.id });
  assert.ok(!r.isError, r.text);
});

test('the web New post form accepts media ids and plain URLs through the API', async () => {
  const r = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: ['https://cdn.example.com/b.jpg'], scheduled_at: '2031-02-01T10:00:00+03:00' });
  assert.equal(r.statusCode, 200, r.body);
  const bad = await api('POST', '/posts', { account_id: accountId, post_type: 'image', media_urls: [] });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /Give the media/);
});
