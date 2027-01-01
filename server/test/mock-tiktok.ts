/**
 * A small fake of TikTok API for Business v1.3 (Accounts API) for tests and local browser testing:
 * OAuth token exchange/refresh/revoke, /business/get, video list/settings/publish, publish status, comments,
 * URL properties and webhook registration. Records every call in `calls`.
 * Run standalone: npx tsx server/test/mock-tiktok.ts 4600 /path/to/upload/dir
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

export interface TTCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  token: string | null;
}

export interface MockTikTok {
  url: string;
  apiBase: string;
  calls: TTCall[];
  state: {
    appId: string;
    secret: string;
    /** accepted access tokens -> open id */
    tokens: Map<string, string>;
    refreshTokens: Map<string, string>;
    counter: number;
    profile: Record<string, any>;
    videos: any[];
    comments: Record<string, any[]>;
    /** publish_id -> status answer */
    publishes: Map<string, { status: string; post_ids?: string[]; reason?: string; body: any }>;
    /** what the next status call answers for new publishes */
    nextPublishOutcome: 'complete' | 'fail' | 'processing';
    properties: Map<string, { signature: string; file_name: string; status: number }>;
    /** directory where the app writes the verification file (the mock reads it like TikTok would read the URL) */
    uploadDir: string | null;
    webhooks: Record<string, string>;
    failNextPublish?: { code: number; message: string };
  };
  close(): Promise<void>;
}

const BIG = '7312345678901234567'; // a 19-digit id like TikTok's

export async function startMockTikTok(port = 0, uploadDir: string | null = null): Promise<MockTikTok> {
  const calls: TTCall[] = [];
  const state: MockTikTok['state'] = {
    appId: '7400000000000000001',
    secret: 'tt_secret_0123456789abcdef0123',
    tokens: new Map(),
    refreshTokens: new Map(),
    counter: 0,
    profile: {
      username: 'moneydatesclub', display_name: 'Money Dates Club', profile_image: 'https://p16.tiktokcdn.com/a.jpg', bio_description: 'Budgeting for couples',
      profile_deep_link: 'https://www.tiktok.com/@moneydatesclub', is_verified: false, is_business_account: true, has_advanced_access: false,
      followers_count: 1520, following_count: 12, total_likes: 20400, videos_count: 3,
    },
    videos: [
      { item_id: `${BIG}1`, media_type: 'VIDEO', caption: '50/50 vs split by income #budget', create_time: Math.floor(Date.now() / 1000) - 3 * 86400, thumbnail_url: 'https://p16.tiktokcdn.com/t1.jpg', share_url: 'https://www.tiktok.com/@moneydatesclub/video/73123456789012345671', embed_url: 'https://www.tiktok.com/embed/1', video_duration: 21.5, likes: 900, comments: 40, shares: 55, favorites: 120, reach: 15000, video_views: 18000, total_time_watched: 180000, average_time_watched: 10.2, full_video_watched_rate: 0.31, new_followers: 44, video_view_retention: [{ second: 0, percentage: 100 }, { second: 3, percentage: 62 }], impression_sources: [{ impression_source: 'For You', percentage: 0.88 }, { impression_source: 'Follow', percentage: 0.07 }], audience_countries: [{ country: 'US', percentage: 0.6 }] },
      { item_id: `${BIG}2`, media_type: 'VIDEO', caption: 'Money date night ideas', create_time: Math.floor(Date.now() / 1000) - 10 * 86400, thumbnail_url: 'https://p16.tiktokcdn.com/t2.jpg', share_url: 'https://www.tiktok.com/@moneydatesclub/video/73123456789012345672', video_duration: 30, likes: 50, comments: 3, shares: 2, favorites: 6, reach: 1500, video_views: 1800, average_time_watched: 7.1, full_video_watched_rate: 0.12, new_followers: 2 },
    ],
    comments: {},
    publishes: new Map(),
    nextPublishOutcome: 'complete',
    properties: new Map(),
    uploadDir,
    webhooks: {},
  };
  state.comments[`${BIG}1`] = [
    { comment_id: '7400000000000000101', video_id: `${BIG}1`, user_id: 'u1', unique_identifier: 'sara.saves', username: 'sara.saves', display_name: 'Sara', text: 'How do we split rent? PLAN please', create_time: String(Math.floor(Date.now() / 1000) - 120), likes: 2, replies: 0, owner: false, status: 'PUBLIC' },
  ];

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    const token = (req.headers['access-token'] as string) ?? null;
    const p = u.pathname.replace(/^\/open_api\/v1\.3/, '');
    calls.push({ method: req.method ?? 'GET', path: p, query: u.searchParams, body, token });
    const ok = (data: unknown) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // write big ids as bare numbers where TikTok does (webhooks / some responses) to exercise safe parsing
      res.end(JSON.stringify({ code: 0, message: 'OK', request_id: `req_${calls.length}`, data }));
    };
    const err = (code: number, message: string, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code, message, request_id: `req_${calls.length}`, data: {} }));
    };
    const appOk = () => body.app_id === state.appId && body.secret === state.secret;

    // ---- OAuth ----
    if (p === '/tt_user/oauth2/token/') {
      if (body.client_id !== state.appId || body.client_secret !== state.secret) return err(40001, 'invalid client');
      if (body.auth_code !== 'good-code') return err(40002, 'auth_code is invalid or expired');
      const n = ++state.counter;
      const at = `act.${n}.abcdefghijklmnop`;
      const rt = `rft.${n}.abcdefghijklmnop`;
      state.tokens.set(at, 'openid-moneydates');
      state.refreshTokens.set(rt, 'openid-moneydates');
      return ok({ access_token: at, token_type: 'Bearer', scope: 'user.info.basic,user.info.username,user.info.stats,user.info.profile,user.account.type,user.insights,video.list,video.insights,video.publish,video.upload,comment.list,comment.list.manage', expires_in: 86400, refresh_token: rt, refresh_token_expires_in: 31536000, open_id: 'openid-moneydates' });
    }
    if (p === '/tt_user/oauth2/refresh_token/') {
      const who = state.refreshTokens.get(body.refresh_token);
      if (!who || body.client_secret !== state.secret) return err(40105, 'refresh_token is invalid');
      const n = ++state.counter;
      const at = `act.${n}.abcdefghijklmnop`;
      state.tokens.set(at, who);
      return ok({ access_token: at, token_type: 'Bearer', expires_in: 86400, refresh_token: body.refresh_token, refresh_token_expires_in: 31000000, open_id: who, scope: 'user.info.basic,video.list,video.insights,video.publish,comment.list,comment.list.manage,user.insights' });
    }
    if (p === '/tt_user/oauth2/revoke/') {
      state.tokens.delete(body.access_token);
      return ok({});
    }

    // ---- app-level (no user token) ----
    if (p === '/business/property/add/') {
      if (!appOk()) return err(40001, 'app secret is wrong');
      const url = body.url_property_meta?.url;
      if (state.properties.has(url)) return err(40002, 'URL property already exists');
      const prop = { signature: `tiktok-developers-site-verification=${Math.random().toString(36).slice(2)}`, file_name: `tiktok${Math.random().toString(36).slice(2, 12)}.txt`, status: 0 };
      state.properties.set(url, prop);
      return ok({ url_property_info: { property_type: body.url_property_meta.property_type, url, property_status: 0, signature: prop.signature, file_name: prop.file_name } });
    }
    if (p === '/business/property/verify/') {
      if (!appOk()) return err(40001, 'app secret is wrong');
      const url = body.url_property_meta?.url;
      const prop = state.properties.get(url);
      if (!prop) return err(40002, 'URL property not found');
      // "read" <url><file_name> = the file the app wrote into its upload dir
      let content = '';
      try {
        content = state.uploadDir ? fs.readFileSync(path.join(state.uploadDir, prop.file_name), 'utf8') : '';
      } catch {}
      prop.status = content === prop.signature ? 1 : 2;
      return ok({ url_property_info: { property_type: 2, url, property_status: prop.status, signature: prop.signature, file_name: prop.file_name } });
    }
    if (p === '/business/webhook/update/') {
      if (!appOk()) return err(40001, 'app secret is wrong');
      state.webhooks[body.event_type] = body.callback_url;
      return ok({ app_id: body.app_id, event_type: body.event_type, callback_url: body.callback_url });
    }

    // ---- user token endpoints ----
    const who = token ? state.tokens.get(token) : undefined;
    if (!who) return err(40105, 'Access token is invalid or has expired', 200);
    const bid = u.searchParams.get('business_id') ?? body.business_id;
    if (bid !== who) return err(40002, 'business_id does not match the access token');

    if (p === '/business/get/') {
      const fields: string[] = JSON.parse(u.searchParams.get('fields') ?? '["display_name","profile_image"]');
      const out: any = {};
      for (const f of fields) if (f in state.profile) out[f] = state.profile[f];
      if (fields.includes('audience_genders')) {
        out.audience_genders = [{ gender: 'Female', percentage: 0.64 }, { gender: 'Male', percentage: 0.36 }];
        out.audience_countries = [{ country: 'US', percentage: 0.55 }];
        out.audience_ages = [{ age: '25-34', percentage: 0.5 }];
        out.audience_cities = [];
      }
      if (u.searchParams.get('start_date')) {
        const start = new Date(u.searchParams.get('start_date') + 'T00:00:00Z');
        const end = new Date(u.searchParams.get('end_date') + 'T00:00:00Z');
        out.metrics = [];
        let i = 0;
        for (let d = start; d <= end; d = new Date(d.getTime() + 86400_000), i++) {
          out.metrics.push({ date: d.toISOString().slice(0, 10), video_views: 500 + i * 10, unique_video_views: 400 + i, profile_views: 20 + i, likes: 40, comments: 4, shares: 3, daily_total_followers: 1400 + i * 4, daily_new_followers: 6, daily_lost_followers: 2, engaged_audience: 90, bio_link_clicks: 1, audience_activity: [{ hour: '19', count: 50 }, { hour: '20', count: 80 }] });
        }
      }
      return ok(out);
    }
    if (p === '/business/video/list/') {
      const fields: string[] = JSON.parse(u.searchParams.get('fields') ?? '["item_id"]');
      const filters = u.searchParams.get('filters') ? JSON.parse(u.searchParams.get('filters')!) : null;
      let vids = state.videos;
      if (filters?.video_ids) vids = vids.filter((v) => filters.video_ids.includes(v.item_id));
      const videos = vids.map((v) => Object.fromEntries(Object.entries(v).filter(([k]) => fields.includes(k))));
      return ok({ videos, cursor: 0, has_more: false });
    }
    if (p === '/business/video/settings/') {
      return ok({ privacy_level_options: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'], comment_disabled: false, duet_disabled: false, stitch_disabled: true, max_video_post_duration_sec: 600 });
    }
    if (p === '/business/video/publish/' || p === '/business/photo/publish/') {
      if (state.failNextPublish) {
        const f = state.failNextPublish;
        state.failNextPublish = undefined;
        return err(f.code, f.message);
      }
      const isVideo = p.includes('video');
      if (isVideo && !body.video_url) return err(40002, 'video_url is required');
      if (!isVideo && !body.photo_images?.length) return err(40002, 'photo_images is required');
      if (body.post_info?.is_brand_organic === undefined && !body.post_info?.upload_to_draft) return err(40002, 'is_brand_organic is required');
      const id = `${isVideo ? 'v' : 'p'}_pub_url~v1.${++state.counter}`;
      const outcome = state.nextPublishOutcome;
      state.publishes.set(id, outcome === 'fail' ? { status: 'FAILED', reason: 'frame_rate_check_failed', body } : outcome === 'processing' ? { status: 'PROCESSING_DOWNLOAD', body } : body.post_info?.upload_to_draft || body.post_info?.is_draft ? { status: 'SEND_TO_USER_INBOX', body } : { status: 'PUBLISH_COMPLETE', post_ids: [`${BIG}${state.counter}`], body });
      return ok({ share_id: id });
    }
    if (p === '/business/publish/status/') {
      const pub = state.publishes.get(u.searchParams.get('publish_id') ?? '');
      if (!pub) return err(40002, 'publish_id not found');
      return ok({ status: pub.status, post_ids: pub.post_ids ?? [], reason: pub.reason });
    }
    if (p === '/business/comment/list/') {
      const list = state.comments[u.searchParams.get('video_id') ?? ''] ?? [];
      return ok({ comments: list, cursor: list.length, has_more: false });
    }
    if (p === '/business/comment/create/' || p === '/business/comment/reply/create/') {
      if (!body.text || body.text.length > 1200) return err(40002, 'text must be 1-1200 characters');
      const id = `74000000000000${String(++state.counter).padStart(5, '0')}`;
      const c = { comment_id: id, video_id: body.video_id, parent_comment_id: body.comment_id ?? null, user_id: 'me', unique_identifier: state.profile.username, username: state.profile.username, text: body.text, create_time: String(Math.floor(Date.now() / 1000)), owner: true, status: 'PUBLIC' };
      (state.comments[body.video_id] ??= []).push(c);
      return ok({ comment_id: id, video_id: body.video_id, parent_comment_id: body.comment_id ?? null, create_time: c.create_time, text: body.text, user_id: 'me', unique_identifier: state.profile.username });
    }
    if (p === '/business/comment/like/' || p === '/business/comment/hide/' || p === '/business/comment/delete/') return ok({});
    return err(40400, `mock tiktok: no route ${req.method} ${p}`, 404);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}`;
  return { url, apiBase: `${url}/open_api/v1.3`, calls, state, close: () => new Promise((r) => server.close(() => r())) };
}

if (process.argv[1] && process.argv[1].endsWith('mock-tiktok.ts')) {
  startMockTikTok(Number(process.argv[2] ?? 4600), process.argv[3] ?? null).then((m) => console.log(`mock tiktok on ${m.url}`));
}
