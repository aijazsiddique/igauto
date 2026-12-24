// Headless UI smoke test: loads the built SPA in jsdom against the running local server,
// visits every route and reports runtime errors and key text.
import { JSDOM, VirtualConsole } from 'jsdom';
import fs from 'node:fs';
const B = 'http://localhost:3100';
const cookie = fs.readFileSync('/tmp/cj.txt', 'utf8').split('\n').filter((l) => l.includes('igauto_session')).map((l) => { const p = l.split('\t'); return `${p[5]}=${p[6]}`; })[0];
const routes = (process.argv[2] ?? '/,/inbox,/automations,/flows,/contacts,/broadcasts,/comments,/posts,/analytics,/accounts,/settings,/settings?tab=api,/settings?tab=webhooks,/settings?tab=data,/settings?tab=team,/settings?tab=logs').split(',');
const html = fs.readFileSync('/home/user/igauto/dist/web/index.html', 'utf8');
const jsFile = html.match(/src="(\/assets\/[^"]+\.js)"/)[1];
const js = fs.readFileSync('/home/user/igauto/dist/web' + jsFile, 'utf8');
let failures = 0;
for (const route of routes) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('error', (e) => errors.push(String(e?.message ?? e)));
  vc.on('jsdomError', (e) => { if (!/Could not parse CSS|Not implemented: (navigation|HTMLCanvas)/.test(e.message)) errors.push('jsdom: ' + e.message); });
  const dom = new JSDOM(html.replace(/<script[^>]*src=[^>]*><\/script>/, ''), { url: B + route, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  w.fetch = async (u, o = {}) => {
    const url = new URL(u, B + route);
    const headers = { ...(o.headers ?? {}), cookie };
    const r = await fetch(url, { ...o, headers });
    return r;
  };
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.DOMMatrixReadOnly = class { constructor() { this.m22 = 1; } };
  w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  w.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.onerror = (m) => errors.push('onerror: ' + m);
  w.addEventListener('unhandledrejection', (e) => errors.push('unhandled: ' + (e.reason?.message ?? e.reason)));
  try { w.eval(js); } catch (e) { errors.push('eval: ' + e.message); }
  await new Promise((r) => setTimeout(r, 2500));
  const text = w.document.body.textContent.replace(/\s+/g, ' ').trim();
  const h1 = [...w.document.querySelectorAll('h1')].map((h) => h.textContent).join(' | ');
  const ok = errors.length === 0 && text.length > 50 && !/Internal server error/.test(text);
  if (!ok) failures++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${route.padEnd(24)} h1="${h1}" len=${text.length}${errors.length ? '\n     errors: ' + errors.slice(0, 5).join(' || ') : ''}`);
  if (process.env.DUMP) console.log('     text:', text.slice(0, 700));
  w.close();
}
process.exit(failures ? 1 : 0);
