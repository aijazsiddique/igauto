/**
 * A small fake of the Instagram Graph API + Instagram OAuth used for automated tests
 * and local browser testing. Records every call in `calls`.
 * Run standalone: npx tsx server/test/mock-graph.ts 4010
 */
import http from 'node:http';
import { URL } from 'node:url';

export interface MockCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  /** true when the request came in on the graph.facebook.com stand-in (/fb prefix) */
  fb?: boolean;
}

export interface MockGraph {
  url: string;
  calls: MockCall[];
  close(): Promise<void>;
  reset(): void;
  state: {
    igId: string;
    username: string;
    followers: Record<string, boolean>;
    failNextSend?: { code: number; subcode?: number; message: string };
    containerStatus: string;
    msgCounter: number;
    /** Business Discovery: public business/creator pages by username */
    bd: Record<string, { profile: any; media: any[] }>;
    /** Business Discovery returns a rate-limit error after this many calls */
    bdRateLimitAfter?: number;
    bdCalls: number;
    /** Business Discovery rejects the view_count field */
    bdRejectViewCount?: boolean;
    /** comments per media id (paged 50 at a time); media without an entry get one sample comment */
    comments: Record<string, any[]>;
    /** user ids whose profile can't be read (never messaged the account) */
    noConsent: Record<string, boolean>;
    /** views added to a media's insights (to simulate a post growing) */
    extraViews: Record<string, number>;
    /** media id -> timestamp override */
    postedAt: Record<string, string>;
    /** the next N comment posts fail with this error */
    failComments?: { times: number; status: number; error: { message: string; code: number; error_subcode?: number } };
    /** the next comment is created but the answer is an error (lost response) */
    loseNextCommentResponse?: boolean;
  };
}

export async function startMockGraph(port = 0): Promise<MockGraph> {
  const calls: MockCall[] = [];
  /** container and published media ids that carry the AI info label */
  const aiLabelled = new Set<string>();
  const state: MockGraph['state'] = { igId: '17841400000000001', username: 'demo_shop', followers: {}, containerStatus: 'FINISHED', msgCounter: 0, bd: {}, bdCalls: 0, comments: {}, noConsent: {}, extraViews: {}, postedAt: {} };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw));
    }
    const query = Object.fromEntries(u.searchParams);
    const fb = u.pathname.startsWith('/fb/');
    const path = u.pathname.replace(/^\/fb(?=\/)/, '').replace(/^\/v\d+\.\d+/, '');
    calls.push({ method: req.method ?? 'GET', path, query, body, fb });
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    // ---- test helpers (standalone mock only reads these) ----
    if (path === '/__calls') return json(200, calls);
    if (path === '/__follow') { state.followers[String(query.id)] = true; return json(200, { ok: true }); }

    // ---- OAuth ----
    if (path === '/oauth/authorize') {
      const redirect = new URL(query.redirect_uri!);
      redirect.searchParams.set('code', 'mock-code-123');
      redirect.searchParams.set('state', query.state ?? '');
      res.writeHead(302, { Location: redirect.toString() + '#_' });
      return res.end();
    }
    // ---- Unified login (Facebook Login for Business) ----
    if (path === '/dialog/oauth') {
      const redirect = new URL(query.redirect_uri!);
      redirect.searchParams.set('code', 'mock-fb-code');
      redirect.searchParams.set('state', query.state ?? '');
      res.writeHead(302, { Location: redirect.toString() + '#_=_' });
      return res.end();
    }
    if (fb && path === '/oauth/access_token') {
      if (query.grant_type === 'fb_exchange_token') return json(200, { access_token: 'fb-long-token', token_type: 'bearer', expires_in: 5184000 });
      if (query.code !== 'mock-fb-code' || !query.client_secret || !query.redirect_uri) return json(400, { error: { message: 'Invalid verification code format.', code: 100 } });
      return json(200, { access_token: 'system-user-token', token_type: 'bearer' });
    }
    if (fb && path === '/me/assigned_instagram_accounts') return json(200, { data: [{ id: state.igId, username: state.username }], paging: { cursors: { after: 'x' } } });
    if (fb && path === '/me/permissions') return json(200, { data: [{ permission: 'instagram_basic', status: 'granted' }, { permission: 'instagram_manage_messages', status: 'granted' }] });
    if (fb && path === `/${state.igId}` && req.method === 'GET' && !String(req.headers.authorization ?? '').includes('system-user-token')) {
      return json(400, { error: { message: 'wrong token', code: 190 } });
    }
    if (fb && path === `/${state.igId}` && req.method === 'GET' && !String(query.fields ?? '').startsWith('business_discovery')) {
      return json(200, { id: state.igId, username: state.username, name: 'Demo Shop', profile_picture_url: 'https://example.com/p.jpg', followers_count: 1300, follows_count: 5, media_count: 2 });
    }
    if (path === '/oauth/access_token') {
      return json(200, { access_token: 'short-token', user_id: state.igId, permissions: 'instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_content_publish' });
    }
    if (path === '/access_token') return json(200, { access_token: 'long-token', token_type: 'bearer', expires_in: 5184000 });
    if (path === '/refresh_access_token') return json(200, { access_token: 'long-token-refreshed', token_type: 'bearer', expires_in: 5184000 });

    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ')) return json(400, { error: { message: 'missing token', code: 190 } });

    if (path === '/me' && req.method === 'GET') {
      return json(200, { id: 'app-scoped-1', user_id: state.igId, username: state.username, name: 'Demo Shop', account_type: 'BUSINESS', profile_picture_url: 'https://example.com/p.jpg', followers_count: 1234, media_count: 2 });
    }
    if (path === '/me/messenger_profile') return json(200, { data: [] });

    const parts = path.split('/').filter(Boolean);
    if (parts.length === 2 && parts[1] === 'messages' && req.method === 'POST') {
      if (state.failNextSend) {
        const f = state.failNextSend;
        state.failNextSend = undefined;
        return json(400, { error: { message: f.message, code: f.code, error_subcode: f.subcode } });
      }
      state.msgCounter++;
      return json(200, { recipient_id: body?.recipient?.id ?? 'x', message_id: `mid.out.${state.msgCounter}` });
    }
    if (parts[1] === 'subscribed_apps') return json(200, { success: true });
    if (parts[1] === 'messenger_profile') return json(200, { success: true });
    if (parts[1] === 'replies' && req.method === 'POST') return json(200, { id: `reply_${Date.now()}` });
    if (parts[1] === 'media' && req.method === 'GET') {
      return json(200, { data: [
        { id: 'media_1', caption: 'Budget tips for couples', media_type: 'IMAGE', media_product_type: 'FEED', media_url: 'https://picsum.photos/400', permalink: 'https://instagram.com/p/1', timestamp: '2026-12-20T10:00:00+0000', comments_count: 3, like_count: 10 },
        { id: 'media_2', caption: '50/50 vs split by income', media_type: 'VIDEO', media_product_type: 'REELS', thumbnail_url: 'https://picsum.photos/401', permalink: 'https://instagram.com/reel/2', timestamp: state.postedAt['media_2'] ?? '2026-12-22T10:00:00+0000', comments_count: 8, like_count: 40 },
      ] });
    }
    if (parts[1] === 'media' && req.method === 'POST') {
      // Like Meta: the AI label is not allowed on carousel children
      if (query.is_ai_generated === 'true' && query.is_carousel_item === 'true') {
        return json(400, { error: { message: 'Invalid parameter: is_ai_generated is not supported for carousel items', code: 100 } });
      }
      const cid = `container_${calls.length}`;
      if (query.is_ai_generated === 'true') aiLabelled.add(cid);
      return json(200, { id: cid });
    }
    if (parts[1] === 'media_publish') {
      const pid = `published_${calls.length}`;
      if (aiLabelled.has(String(query.creation_id))) aiLabelled.add(pid);
      return json(200, { id: pid });
    }
    if (parts[1] === 'content_publishing_limit') return json(200, { data: [{ quota_usage: 1, config: { quota_total: 100, quota_duration: 86400 } }] });
    if (parts[1] === 'comments' && req.method === 'POST') {
      const f = state.failComments;
      if (f && f.times > 0) {
        f.times--;
        return json(f.status, { error: f.error });
      }
      const cid = `comment_${calls.length}`;
      (state.comments[parts[0]!] ??= []).push({ id: cid, text: String(query.message ?? ''), username: state.username, timestamp: new Date().toISOString() });
      if (state.loseNextCommentResponse) {
        state.loseNextCommentResponse = false;
        return json(500, { error: { message: 'An unexpected error has occurred. Please retry your request later.', code: 2 } });
      }
      return json(200, { id: cid });
    }
    if (parts[1] === 'comments') {
      const list = state.comments[parts[0]!];
      if (!list) return json(200, { data: [{ id: 'c1', text: 'LINK please', username: 'fan1', timestamp: '2026-12-22T11:00:00+0000' }] });
      const lim = Math.min(Number(query.limit ?? 25), 50);
      const after = Number(query.after ?? 0);
      const slice = list.slice(after, after + lim);
      const more = after + lim < list.length;
      return json(200, { data: slice, paging: more ? { cursors: { after: String(after + lim) }, next: `${u.origin}${u.pathname}?after=${after + lim}` } : { cursors: {} } });
    }
    if (parts[1] === 'insights') {
      const metrics = String(query.metric ?? '').split(',').filter(Boolean);
      const target = parts[0]!;
      const isAccount = target === state.igId;
      if (isAccount) {
        if (query.metric === 'follower_count') return json(200, { data: [{ name: 'follower_count', values: [{ value: 5, end_time: '2026-12-22T08:00:00+0000' }, { value: 7, end_time: '2026-12-23T08:00:00+0000' }] }] });
        if (metrics.includes('website_clicks')) return json(400, { error: { message: '(#100) metric[0] must be one of the following values: reach, views', code: 100 } });
        if (query.metric === 'online_followers') {
          return json(200, { data: [{ name: 'online_followers', period: 'lifetime', values: [
            { value: { '0': 10, '1': 5, '20': 90, '21': 120 }, end_time: '2026-12-22T08:00:00+0000' },
            { value: { '0': 12, '1': 7, '20': 110, '21': 100 }, end_time: '2026-12-23T08:00:00+0000' },
            { value: {}, end_time: '2026-12-24T08:00:00+0000' },
          ] }] });
        }
        if (query.metric === 'reach' && query.metric_type === 'time_series') {
          return json(200, { data: [{ name: 'reach', period: 'day', values: [{ value: 30, end_time: '2026-12-22T08:00:00+0000' }, { value: 70, end_time: '2026-12-23T08:00:00+0000' }] }] });
        }
        const dims: Record<string, string[]> = {
          media_product_type: ['REELS', 'FEED', 'STORY'],
          follow_type: ['FOLLOWER', 'NON_FOLLOWER'],
          contact_button_type: ['BOOK_NOW', 'EMAIL'],
          age: ['18-24', '25-34'],
          gender: ['F', 'M'],
          country: ['IN', 'QA', 'US'],
          city: ['Doha, Ad Dawhah', 'Mumbai, Maharashtra'],
        };
        if (query.breakdown === 'follower_type') return json(400, { error: { message: 'An unknown error has occurred.', code: 1 } });
        return json(200, { data: metrics.map((m) => {
          const tv: any = { value: 100 };
          if (query.breakdown) {
            const vals = dims[String(query.breakdown)] ?? ['X'];
            tv.breakdowns = [{ dimension_keys: [query.breakdown], results: vals.map((v, i) => ({ dimension_values: [v], value: 60 - i * 20 })) }];
          }
          return { name: m, period: query.period, total_value: tv };
        }) });
      }
      // media insights
      const reel = target === 'media_2' || target.startsWith('reel_');
      if (reel) {
        const bad = metrics.find((m) => ['follows', 'profile_visits', 'profile_activity', 'navigation'].includes(m));
        if (bad) return json(400, { error: { message: `(#100) metric[${metrics.indexOf(bad)}] must be one of the following values: views, reach, likes`, code: 100 } });
      }
      if (metrics.some((m) => m === 'facebook_views')) return json(400, { error: { message: 'This media was not shared to Facebook', code: 100 } });
      if (metrics.some((m) => m === 'crossposted_views')) return json(500, { error: { message: 'Fatal', code: 1 } });
      const base: Record<string, number> = { views: 1000 + (state.extraViews[target] ?? 0), reach: 800, likes: 50, comments: 5, shares: 20, saved: 10, reposts: 2, total_interactions: 87, ig_reels_avg_watch_time: 6500, ig_reels_video_view_total_time: 6500000, reels_skip_rate: 42.5, follows: 4, profile_visits: 12, total_views: 1100, total_likes: 55, total_comments: 6 };
      return json(200, { data: metrics.map((m) => {
        if (query.breakdown) {
          return { name: m, period: 'lifetime', total_value: { value: 9, breakdowns: [{ dimension_keys: [query.breakdown], results: [{ dimension_values: ['BIO_LINK_CLICKED'], value: 7 }, { dimension_values: ['EMAIL'], value: 2 }] }] } };
        }
        return { name: m, period: 'lifetime', values: [{ value: base[m] ?? 100 }] };
      }) });
    }
    if (parts.length === 1 && req.method === 'GET' && String(query.fields ?? '').startsWith('business_discovery')) {
      state.bdCalls++;
      if (state.bdRateLimitAfter !== undefined && state.bdCalls > state.bdRateLimitAfter) {
        return json(400, { error: { message: 'Application request limit reached', code: 4 } });
      }
      const f = String(query.fields);
      if (state.bdRejectViewCount && f.includes('view_count')) {
        return json(400, { error: { message: '(#100) Tried accessing nonexisting field (view_count)', code: 100 } });
      }
      const user = f.match(/username\(([^)]+)\)/)?.[1] ?? '';
      const page = state.bd[user];
      if (!page) return json(400, { error: { message: 'Invalid user id', code: 110, error_subcode: 2207013 } });
      const out: any = {};
      if (f.includes('followers_count')) Object.assign(out, page.profile);
      const lim = Number(f.match(/\.limit\((\d+)\)/)?.[1] ?? 0);
      if (lim) {
        const after = Number(f.match(/\.after\(([^)]+)\)/)?.[1] ?? 0);
        const slice = page.media.slice(after, after + lim).map((m) => {
          if (f.includes('view_count')) return m;
          const { view_count: _v, ...rest } = m;
          return rest;
        });
        const next = after + lim < page.media.length ? String(after + lim) : undefined;
        out.media = { data: slice, paging: next ? { cursors: { before: String(after), after: next } } : { cursors: { before: String(after) } } };
      }
      out.id = page.profile.id;
      return json(200, { business_discovery: out, id: parts[0] });
    }
    if (parts.length === 1 && req.method === 'GET') {
      const id = parts[0]!;
      if (id.startsWith('container_')) return json(200, { status_code: state.containerStatus, status: state.containerStatus });
      if (id.startsWith('published_')) {
        if (String(query.fields ?? '') === 'is_ai_generated') return json(200, { id, is_ai_generated: aiLabelled.has(id) });
        return json(200, { id, permalink: `https://instagram.com/p/${id}` });
      }
      if (id === 'media_2' || id.startsWith('reel_')) return json(200, { id, caption: `Reel ${id}`, media_type: 'VIDEO', media_product_type: 'REELS', thumbnail_url: 'https://picsum.photos/401', permalink: `https://instagram.com/reel/${id}`, timestamp: state.postedAt[id] ?? '2026-12-22T10:00:00+0000', comments_count: 8, like_count: 40 });
      if (id.startsWith('media_')) return json(200, { id, caption: `Giveaway post ${id} - comment and tag a friend`, media_type: 'IMAGE', media_product_type: 'FEED', permalink: `https://instagram.com/p/${id}`, timestamp: '2026-12-20T10:00:00+0000', comments_count: 3, like_count: 10 });
      if (id.startsWith('missing_')) return json(400, { error: { message: 'Object does not exist', code: 100, error_subcode: 33 } });
      if (state.noConsent[id]) return json(400, { error: { message: 'User consent is required to access user profile', code: 230 } });
      // user profile
      return json(200, { name: `User ${id}`, username: `user_${id}`, profile_pic: 'https://example.com/u.jpg', follower_count: 10, is_user_follow_business: !!state.followers[id], is_business_follow_user: false });
    }
    if (parts.length === 1 && req.method === 'POST') return json(200, { success: true }); // hide comment
    if (parts.length === 1 && req.method === 'DELETE') return json(200, { success: true });
    return json(404, { error: { message: `mock: no route ${req.method} ${path}`, code: 100 } });
  });

  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const addr = server.address() as any;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    state,
    reset() {
      calls.length = 0;
      aiLabelled.clear();
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startMockGraph(Number(process.argv[2] ?? 4010)).then((m) => console.log(`mock graph on ${m.url}`));
}
