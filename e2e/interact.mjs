// Interaction test in jsdom: create an automation through the UI, open the flow canvas, reply from the inbox.
import { JSDOM, VirtualConsole } from 'jsdom';
import fs from 'node:fs';
const B = 'http://localhost:3100';
const cookie = fs.readFileSync('/tmp/cj.txt', 'utf8').split('\n').filter((l) => l.includes('igauto_session')).map((l) => { const p = l.split('\t'); return `${p[5]}=${p[6]}`; })[0];
const html = fs.readFileSync('/home/user/igauto/dist/web/index.html', 'utf8');
const js = fs.readFileSync('/home/user/igauto/dist/web' + html.match(/src="(\/assets\/[^"]+\.js)"/)[1], 'utf8');
const api = async (p, o = {}) => (await fetch(B + '/api/v1' + p, { ...o, headers: { cookie, 'content-type': 'application/json', 'x-requested-with': 'igauto', ...(o.headers ?? {}) } })).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(route) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('error', (e) => errors.push(String(e?.message ?? e)));
  vc.on('jsdomError', (e) => { if (!/Could not parse CSS|Not implemented/.test(e.message)) errors.push('jsdom: ' + e.message); });
  const dom = new JSDOM(html.replace(/<script[^>]*src=[^>]*><\/script>/, ''), { url: B + route, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  w.fetch = (u, o = {}) => fetch(new URL(u, B + route), { ...o, headers: { ...(o.headers ?? {}), cookie } });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.DOMMatrixReadOnly = class { constructor() { this.m22 = 1; } };
  w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.confirm = () => true;
  w.eval(js);
  await sleep(1500);
  const $ = (sel) => w.document.querySelector(sel);
  const $$ = (sel) => [...w.document.querySelectorAll(sel)];
  const byText = (sel, t) => $$(sel).find((e) => e.textContent.trim().includes(t));
  const type = (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? w.HTMLSelectElement.prototype : w.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const key = (el, k) => el.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true }));
  const click = (el) => { if (!el) throw new Error('element not found'); el.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); };
  return { w, $, $$, byText, type, key, click, errors, text: () => w.document.body.textContent.replace(/\s+/g, ' ') };
}
const check = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) process.exitCode = 1; };

// 1) Create a comment → DM automation with the quick setup
{
  const p = await open('/automations');
  p.click(p.byText('button', 'New automation'));
  await sleep(300);
  const kw = p.$$('input').find((i) => i.placeholder?.includes('LINK'));
  p.type(kw, 'BUDGET'); p.key(kw, 'Enter');
  const link = p.$$('input').find((i) => i.placeholder === 'https://…');
  p.type(link, 'https://example.com/budget-planner');
  const name = p.$$('input').find((i) => i.placeholder === 'Comment on post');
  p.type(name, 'Reel: BUDGET planner');
  await sleep(100);
  p.click(p.byText('button', 'Create'));
  await sleep(1500);
  const autos = await api('/automations');
  const a = autos.find((x) => x.name === 'Reel: BUDGET planner');
  check(!!a && a.flow_id && a.config.keywords[0] === 'BUDGET', 'automation created from the UI with a flow');
  check(p.text().includes('Reel: BUDGET planner'), 'automation listed on the page');
  check(p.errors.length === 0, 'no console errors on automations page ' + p.errors.join('; '));
  globalThis.flowId = a?.flow_id;
  p.w.close();
}

// 2) Comment webhook triggers it (signed fake webhook)
{
  const { execSync } = await import('node:child_process');
  execSync('node simulate.mjs comment');
  const crypto = await import('node:crypto');
  const body = JSON.stringify({ object: 'instagram', entry: [{ id: '17841400000000001', time: Date.now(), changes: [{ field: 'comments', value: { from: { id: '6001', username: 'nora.money' }, media: { id: 'media_2' }, id: 'cmt_b_' + Date.now(), text: 'budget!' } }] }] });
  await fetch(B + '/webhooks/instagram', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', 'abcdef0123456789abcdef0123456789').update(body).digest('hex') } });
  await sleep(2500);
  const comments = await api('/comments');
  const c = comments.find((x) => x.from_username === 'nora.money');
  check(c && c.replied && c.dm_sent, 'comment got a public reply and a private DM');
}

// 3) Flow canvas renders the generated flow
{
  const p = await open('/flows/' + globalThis.flowId);
  await sleep(1000);
  const t = p.text();
  check(t.includes('Send me the link') && t.includes('Send message'), 'flow canvas shows nodes and button outputs');
  const node = p.$$('.react-flow__node')[1];
  if (node) { p.click(node); await sleep(300); }
  check(p.text().includes('Buttons'), 'clicking a node opens the editor panel');
  p.click(p.byText('button', 'Save'));
  await sleep(800);
  check(p.text().includes('Flow saved'), 'flow saves');
  check(p.errors.length === 0, 'no console errors on flow editor ' + p.errors.join('; '));
  p.w.close();
}

// 4) Inbox reply
{
  const convos = await api('/conversations');
  const c = convos.find((x) => x.in_window);
  const p = await open('/inbox/' + c.id);
  await sleep(800);
  const ta = p.$$('textarea').find((t) => t.placeholder?.startsWith('Write a reply'));
  p.type(ta, 'Hi! Yes, we ship to Qatar 🇶🇦');
  await sleep(100);
  p.click(p.$('button[aria-label="Send"]'));
  await sleep(1500);
  const msgs = await api(`/contacts/${c.id}/messages`);
  check(msgs.some((m) => m.direction === 'out' && m.text.includes('ship to Qatar') && m.source === 'inbox'), 'inbox reply sent and stored');
  check(p.text().includes('ship to Qatar'), 'reply shows in the conversation');
  p.click(p.byText('button', 'Pause bot'));
  await sleep(800);
  const cd = await api(`/contacts/${c.id}`);
  check(!!cd.automation_paused_until, 'pause bot sets automation pause');
  check(p.errors.length === 0, 'no console errors in inbox ' + p.errors.join('; '));
  p.w.close();
}

// 5) Settings: create API key via UI, then call MCP with it
{
  const p = await open('/settings?tab=api');
  const inp = p.$$('input').find((i) => i.placeholder?.startsWith('Key name'));
  p.type(inp, 'Claude agent');
  p.click(p.byText('button', 'Create'));
  await sleep(1000);
  const key = p.$$('input').map((i) => i.value).find((v) => v.startsWith('iga_'));
  check(!!key, 'API key shown once after creation');
  const r = await fetch(B + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_automations', arguments: {} } }) });
  const j = await r.json();
  check(j.result?.content?.[0]?.text?.includes('BUDGET'), 'MCP list_automations works with the new key');
  p.w.close();
}
