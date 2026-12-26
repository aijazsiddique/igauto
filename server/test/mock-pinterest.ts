/**
 * A small fake of Pinterest API v5 (production at /, sandbox at /sandbox) plus the OAuth page and the S3 video upload.
 * Used by the automated tests and for local browser testing. Records every call in `calls`.
 * Run standalone: npx tsx server/test/mock-pinterest.ts 4400
 */
import http from 'node:http';
import { URL } from 'node:url';

export interface PinCall {
  method: string;
  path: string;
  sandbox: boolean;
  query: URLSearchParams;
  body: any;
  headers: http.IncomingHttpHeaders;
  bytes: number;
}

export interface MockPinterest {
  url: string;
  calls: PinCall[];
  state: {
    appId: string;
    appSecret: string;
    /** production create Pin / create board answer 403 code 29 (Trial access) */
    trial: boolean;
    tokenCounter: number;
    /** access tokens that are accepted */
    tokens: Map<string, { sandbox: boolean; user: string }>;
    boards: Record<string, { id: string; name: string; description: string; privacy: string; pin_count: number; follower_count: number }[]>;
    pins: { id: string; board_id: string; title: string; description: string; link: string | null; created_at: string; sandbox: boolean; media_type: string }[];
    mediaChecks: Record<string, number>;
    /** which trend list day 0, 1, 2 ... is served */
    trendDay: number;
    trendsForbidden?: boolean;
    failNextPin?: { status: number; code: number; message: string };
  };
  close(): Promise<void>;
}

export const TREND_DAYS: string[][] = [
  ['budget planner', 'couples budget', 'cash stuffing', 'sinking funds', 'debt payoff'],
  ['couples budget', 'budget planner', 'no spend challenge', 'cash stuffing', 'sinking funds'],
  ['no spend challenge', 'couples budget', 'budget planner', 'meal plan budget', 'cash stuffing'],
];

function series(seed: number) {
  const out: Record<string, number> = {};
  const start = Date.UTC(2025, 11, 28);
  for (let w = 0; w < 52; w++) out[new Date(start + w * 7 * 86400_000).toISOString().slice(0, 10)] = Math.min(100, Math.round(20 + ((seed * 7 + w * 3) % 60) + w / 2));
  return out;
}

export async function startMockPinterest(port = 0): Promise<MockPinterest> {
  const calls: PinCall[] = [];
  const state: MockPinterest['state'] = {
    appId: '1512345',
    appSecret: 'pin_secret_0123456789abcdef',
    trial: false,
    tokenCounter: 0,
    tokens: new Map(),
    boards: {},
    pins: [],
    mediaChecks: {},
    trendDay: 0,
  };
  const users: Record<string, any> = {
    'user-main': { id: '9000001', username: 'moneydatesclub', business_name: 'Money Dates Club', account_type: 'BUSINESS', follower_count: 120, following_count: 5, monthly_views: 5400, board_count: 2, pin_count: 14, profile_image: 'https://i.pinimg.com/avatar.jpg', website_url: 'https://moneydates.example' },
  };
  state.tokens.set('sandbox-paste-token-0123456789', { sandbox: true, user: 'user-main' });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBuf = Buffer.concat(chunks);
    const raw = rawBuf.toString('utf8');
    const ct = String(req.headers['content-type'] ?? '');
    let body: any = {};
    if (ct.includes('application/json')) {
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    } else if (ct.includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
    const sandbox = u.pathname.startsWith('/sandbox/');
    const path = u.pathname.replace(/^\/sandbox(?=\/)/, '');
    calls.push({ method: req.method ?? 'GET', path, sandbox, query: u.searchParams, body, headers: req.headers, bytes: rawBuf.length });
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    // ---- OAuth page (www.pinterest.com/oauth/) ----
    if (path === '/oauth/' || path === '/oauth') {
      const redirect = new URL(u.searchParams.get('redirect_uri')!);
      redirect.searchParams.set('code', 'pin-code-123');
      redirect.searchParams.set('state', u.searchParams.get('state') ?? '');
      res.writeHead(302, { Location: redirect.toString() });
      return res.end();
    }
    // ---- S3 upload ----
    if (path === '/s3upload' && req.method === 'POST') {
      if (!ct.startsWith('multipart/form-data') || !raw.includes('name="key"') || !raw.includes('name="file"')) return json(400, { message: 'bad upload' });
      res.writeHead(204);
      return res.end();
    }
    if (!path.startsWith('/v5/')) return json(404, { code: 404, message: 'not found' });
    const p = path.slice(3);

    // ---- token endpoint ----
    if (p === '/oauth/token' && req.method === 'POST') {
      const expected = 'Basic ' + Buffer.from(`${state.appId}:${state.appSecret}`).toString('base64');
      if (req.headers.authorization !== expected) return json(401, { code: 2, message: 'Authentication failed.' });
      if (body.grant_type === 'authorization_code') {
        if (body.code !== 'pin-code-123') return json(400, { code: 1, message: 'Invalid authorization code' });
        const tok = `${sandbox ? 'sbx' : 'prod'}-access-${++state.tokenCounter}`;
        state.tokens.set(tok, { sandbox, user: 'user-main' });
        return json(200, { access_token: tok, refresh_token: `${sandbox ? 'sbx' : 'prod'}-refresh-${state.tokenCounter}`, expires_in: 2592000, refresh_token_expires_in: 5184000, scope: String(body.scope ?? 'boards:read,boards:write,pins:read,pins:write,user_accounts:read'), token_type: 'bearer', response_type: 'authorization_code' });
      }
      if (body.grant_type === 'refresh_token') {
        if (!String(body.refresh_token ?? '').includes('-refresh-')) return json(400, { code: 1, message: 'Invalid refresh token' });
        const tok = `${sandbox ? 'sbx' : 'prod'}-access-${++state.tokenCounter}`;
        state.tokens.set(tok, { sandbox, user: 'user-main' });
        return json(200, { access_token: tok, refresh_token: `${sandbox ? 'sbx' : 'prod'}-refresh-${state.tokenCounter}`, expires_in: 2592000, refresh_token_expires_in: 5184000, token_type: 'bearer' });
      }
      return json(400, { code: 1, message: 'unsupported grant' });
    }
    if (p === '/oauth/token/revoke') return json(200, {});

    // ---- everything else needs a token for the right host ----
    const auth = String(req.headers.authorization ?? '');
    const tk = state.tokens.get(auth.replace(/^Bearer /, ''));
    if (!tk) return json(401, { code: 2, message: 'Authentication failed.' });
    if (tk.sandbox !== sandbox) return json(401, { code: 2, message: 'Authentication failed. Token is for another environment.' });
    const me = users[tk.user];
    const boardKey = `${sandbox ? 'sbx' : 'prod'}`;
    const boards = (state.boards[boardKey] ??= sandbox
      ? []
      : [
          { id: '700000001', name: 'Couples budgeting', description: 'Money tips for couples', privacy: 'PUBLIC', pin_count: 9, follower_count: 40 },
          { id: '700000002', name: 'Budget templates', description: '', privacy: 'PUBLIC', pin_count: 5, follower_count: 12 },
        ]);

    if (p === '/user_account' && req.method === 'GET') return json(200, me);
    if (p === '/boards' && req.method === 'GET') return json(200, { items: boards.map((b) => ({ ...b, media: { image_cover_url: `https://i.pinimg.com/${b.id}.jpg` } })), bookmark: null });
    if (p === '/boards' && req.method === 'POST') {
      if (state.trial && !sandbox) return json(403, { code: 29, message: 'Apps with Trial access may not create Boards in production' });
      if (!body.name) return json(400, { code: 1, message: 'name required' });
      const b = { id: String(700000100 + boards.length), name: body.name, description: body.description ?? '', privacy: body.privacy ?? 'PUBLIC', pin_count: 0, follower_count: 0 };
      boards.push(b);
      return json(201, b);
    }
    if (p === '/pins' && req.method === 'POST') {
      if (state.failNextPin) {
        const f = state.failNextPin;
        state.failNextPin = undefined;
        return json(f.status, { code: f.code, message: f.message });
      }
      if (state.trial && !sandbox) return json(403, { code: 29, message: 'Apps with Trial access may not create Pins in production' });
      if (!boards.some((b) => b.id === body.board_id)) return json(404, { code: 40, message: 'Board not found.' });
      const ms = body.media_source ?? {};
      if (ms.source_type === 'video_id') {
        if ((state.mediaChecks[ms.media_id] ?? 0) < 2) return json(400, { code: 1, message: 'Media not ready' });
      } else if (ms.source_type === 'image_url') {
        if (!ms.url) return json(400, { code: 1, message: 'url required' });
      } else if (ms.source_type === 'multiple_image_urls') {
        if (!Array.isArray(ms.items) || ms.items.length < 2 || ms.items.length > 5) return json(400, { code: 1, message: 'items must be 2-5' });
      } else return json(400, { code: 1, message: 'bad media_source' });
      if (String(body.title ?? '').length > 100) return json(400, { code: 1, message: 'title too long' });
      const pin = { id: String(880000000 + state.pins.length + 1), board_id: body.board_id, title: body.title ?? '', description: body.description ?? '', link: body.link ?? null, created_at: new Date().toISOString(), sandbox, media_type: ms.source_type };
      state.pins.push(pin);
      return json(201, { ...pin, media: { media_type: ms.source_type === 'video_id' ? 'video' : 'image' } });
    }
    if (p === '/pins' && req.method === 'GET') {
      const mine = state.pins.filter((x) => x.sandbox === sandbox).slice().reverse();
      const size = Number(u.searchParams.get('page_size') ?? 25);
      const from = Number(u.searchParams.get('bookmark') ?? 0);
      const page = mine.slice(from, from + size);
      return json(200, {
        items: page.map((x) => ({ ...x, media: { media_type: 'image', images: { '400x300': { url: `https://i.pinimg.com/400x300/${x.id}.jpg` } } } })),
        bookmark: from + size < mine.length ? String(from + size) : null,
      });
    }
    const pinDel = p.match(/^\/pins\/(\d+)$/);
    if (pinDel && req.method === 'DELETE') {
      state.pins = state.pins.filter((x) => x.id !== pinDel[1]);
      res.writeHead(204);
      return res.end();
    }
    if (p === '/media' && req.method === 'POST') {
      if (sandbox) return json(400, { code: 1, message: 'Video not supported in sandbox' });
      const id = String(5500 + Object.keys(state.mediaChecks).length + 1);
      state.mediaChecks[id] = 0;
      const base = `http://${req.headers.host}`;
      return json(201, { media_id: id, media_type: 'video', upload_url: `${base}/s3upload`, upload_parameters: { key: `uploads/${id}`, policy: 'cG9saWN5', 'x-amz-signature': 'sig', 'Content-Type': 'multipart/form-data' } });
    }
    const media = p.match(/^\/media\/(\d+)$/);
    if (media) {
      const n = (state.mediaChecks[media[1]!] = (state.mediaChecks[media[1]!] ?? 0) + 1);
      return json(200, { media_id: media[1], media_type: 'video', status: n >= 2 ? 'succeeded' : 'processing' });
    }
    const trend = p.match(/^\/trends\/keywords\/([^/]+)\/top\/([^/]+)$/);
    if (trend) {
      if (state.trendsForbidden) return json(403, { code: 3, message: 'Not authorized to access the trends API' });
      const list = TREND_DAYS[Math.min(state.trendDay, TREND_DAYS.length - 1)]!;
      const limit = Number(u.searchParams.get('limit') ?? 50);
      const inc = u.searchParams.getAll('include_keywords');
      const words = inc.length ? list.filter((k) => inc.some((w) => k.includes(w))) : list;
      return json(200, {
        trends: words.slice(0, limit).map((k, i) => ({
          keyword: k,
          pct_growth_wow: 50 - i * 10 + state.trendDay * 5,
          pct_growth_mom: 120 - i * 15,
          pct_growth_yoy: 300 - i * 40,
          time_series: series(i + k.length),
          demographics: u.searchParams.get('include_demographics') === 'true' ? { age_distribution: { '25-34': 0.5, '35-44': 0.3 }, gender_distribution: { female: 0.8, male: 0.2 } } : undefined,
        })),
      });
    }
    if (p === '/trends/topics/featured') {
      return json(200, [{ interest: u.searchParams.get('interest') ?? 'ALL', market: u.searchParams.get('region'), trends: [{ id: 't1', title: 'Cosy budget nights', description: 'Saving money at home', percent_growth_mom: 85, related_interests: ['FINANCE'], related_searches: ['budget date night', 'cheap date ideas'], time_series: series(3), pins: [{ src: 'https://i.pinimg.com/t1.jpg', width: 236, height: 354, id: '1', color: '#eee' }] }] }]);
    }
    if (p === '/user_account/analytics') {
      if (sandbox) return json(404, { code: 1, message: 'Not supported in sandbox' });
      const start = new Date(u.searchParams.get('start_date') + 'T00:00:00Z');
      const end = new Date(u.searchParams.get('end_date') + 'T00:00:00Z');
      const daily = [];
      for (let d = start.getTime(), i = 0; d <= end.getTime(); d += 86400_000, i++) {
        daily.push({ date: new Date(d).toISOString().slice(0, 10), data_status: 'READY', metrics: { IMPRESSION: 100 + i, ENGAGEMENT: 10, SAVE: 3, PIN_CLICK: 5, OUTBOUND_CLICK: 2 } });
      }
      return json(200, { all: { daily_metrics: daily, summary_metrics: { IMPRESSION: 1 } } });
    }
    if (p === '/pins/analytics') {
      const ids = u.searchParams.getAll('pin_ids');
      const out: Record<string, any> = {};
      for (const [i, id] of ids.entries()) out[id] = { all: { summary_metrics: { IMPRESSION: 1000 - i * 10, SAVE: 20 + i, PIN_CLICK: 30, OUTBOUND_CLICK: 7 }, lifetime_metrics: { TOTAL_COMMENTS: 1, TOTAL_REACTIONS: 2 } } };
      return json(200, out);
    }
    return json(404, { code: 404, message: `mock: no route ${req.method} ${p}` });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const addr = server.address() as any;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    state,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

if (process.argv[1]?.endsWith('mock-pinterest.ts')) {
  const port = Number(process.argv[2] ?? 4400);
  startMockPinterest(port).then((m) => console.log(`mock Pinterest on ${m.url}`));
}
