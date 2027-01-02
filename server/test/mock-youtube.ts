/**
 * A small fake of Google OAuth, the YouTube Data API v3 (incl. resumable uploads and thumbnails) and the YouTube Analytics
 * API v2, for tests and local browser testing. Records every call in `calls`.
 * Run standalone: npx tsx server/test/mock-youtube.ts 4700
 */
import http from 'node:http';

export interface YTCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  token: string | null;
  headers: http.IncomingHttpHeaders;
}

export interface MockYouTube {
  url: string;
  calls: YTCall[];
  state: {
    clientId: string;
    clientSecret: string;
    tokens: Set<string>;
    refreshTokens: Set<string>;
    counter: number;
    own: any; // the connected channel
    channels: Map<string, any>; // other (competitor) channels by id
    handles: Map<string, string>; // @handle (lowercase) -> channel id
    videos: Map<string, any>; // every video by id
    uploads: Map<string, string[]>; // uploads playlist id -> video ids (newest first)
    threads: Map<string, any[]>; // video id -> comment threads
    held: any[]; // held-for-review threads of the own channel
    sessions: Map<string, { resource: any; size: number; received: Buffer[]; bytes: number; query: URLSearchParams }>;
    failNextChunk: number; // answer the next n chunk PUTs with 503
    refusePaidPart: boolean;
    nextUploadStatus: 'processed' | 'uploaded' | 'rejected';
    thumbnails: Map<string, number>;
    playlists: { id: string; title: string; items: string[] }[];
    moderation: { ids: string; status: string; ban: boolean }[];
    expireAllTokens?: boolean;
    revokeRefresh?: boolean;
    file: Buffer; // served at /files/video.mp4
  };
  close(): Promise<void>;
}

const OWN = 'UCownChannel0000000000aa';
const RIVAL = 'UCrivalChannel00000000bb';
const RIVAL2 = 'UCrivalTwo0000000000000c';

function vid(n: number) {
  return `vid${String(n).padStart(8, '0')}`; // 11 chars
}

export async function startMockYouTube(port = 0): Promise<MockYouTube> {
  const calls: YTCall[] = [];
  const now = Date.now();
  const file = Buffer.alloc(600 * 1024, 7);
  Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(file, 0); // "....ftypisom"
  const state: MockYouTube['state'] = {
    // fake values, built from parts so secret scanners don't take them for real credentials
    clientId: '123456789012-' + 'fakeclientidfortestsonly' + '.apps.' + 'googleusercontent.com',
    clientSecret: ['GOCSPX', 'fakesecretfortestsonly000000'].join('-'),
    tokens: new Set(),
    refreshTokens: new Set(),
    counter: 0,
    own: {
      id: OWN,
      snippet: { title: 'Money Dates Club', description: 'Budgeting for couples', customUrl: '@moneydatesclub', publishedAt: '2026-11-01T00:00:00Z', country: 'QA', thumbnails: { high: { url: 'https://yt3.ggpht.com/own.jpg' } } },
      statistics: { subscriberCount: '1520', viewCount: '88000', videoCount: '3', hiddenSubscriberCount: false },
      contentDetails: { relatedPlaylists: { uploads: `UU${OWN.slice(2)}` } },
      status: { madeForKids: false },
    },
    channels: new Map(),
    handles: new Map(),
    videos: new Map(),
    uploads: new Map(),
    threads: new Map(),
    held: [],
    sessions: new Map(),
    failNextChunk: 0,
    refusePaidPart: false,
    nextUploadStatus: 'processed',
    thumbnails: new Map(),
    playlists: [{ id: 'PLbudgeting0000000001', title: 'Budget tips', items: [] }],
    moderation: [],
    file,
  };
  // own videos: a Short and a long video
  const mk = (id: string, channelId: string, o: any) => ({
    id,
    snippet: { channelId, title: o.title, description: o.description ?? '', publishedAt: o.publishedAt, tags: o.tags ?? [], categoryId: '22', liveBroadcastContent: 'none', thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hq.jpg` } } },
    contentDetails: { duration: o.duration },
    statistics: { viewCount: String(o.views), likeCount: String(o.likes ?? 0), commentCount: String(o.comments ?? 0) },
    status: { privacyStatus: o.privacy ?? 'public', uploadStatus: 'processed', madeForKids: false },
  });
  state.videos.set(vid(1), mk(vid(1), OWN, { title: '50/50 vs split by income #shorts', publishedAt: new Date(now - 30 * 3600_000).toISOString(), duration: 'PT45S', views: 12000, likes: 800, comments: 30 }));
  state.videos.set(vid(2), mk(vid(2), OWN, { title: 'How we budget as a couple (full system)', publishedAt: new Date(now - 10 * 86400_000).toISOString(), duration: 'PT12M30S', views: 3400, likes: 210, comments: 25 }));
  state.uploads.set(`UU${OWN.slice(2)}`, [vid(1), vid(2)]);
  // competitor channels: rival with 12 videos (shorts + long), one outlier of each
  const rival = {
    id: RIVAL,
    snippet: { title: 'Rival Money', description: 'Money for couples', customUrl: '@rivalmoney', publishedAt: '2020-01-01T00:00:00Z', thumbnails: { high: { url: 'https://yt3.ggpht.com/rival.jpg' } } },
    statistics: { subscriberCount: '52000', viewCount: '9000000', videoCount: '12', hiddenSubscriberCount: false },
    contentDetails: { relatedPlaylists: { uploads: `UU${RIVAL.slice(2)}` } },
  };
  const rival2 = {
    id: RIVAL2,
    snippet: { title: 'Second Rival', description: '', customUrl: '@secondrival', publishedAt: '2021-01-01T00:00:00Z', thumbnails: {} },
    statistics: { subscriberCount: '9000', viewCount: '100000', videoCount: '0', hiddenSubscriberCount: false },
    contentDetails: { relatedPlaylists: { uploads: `UU${RIVAL2.slice(2)}` } },
  };
  state.channels.set(RIVAL, rival);
  state.channels.set(RIVAL2, rival2);
  state.handles.set('@rivalmoney', RIVAL);
  state.handles.set('@secondrival', RIVAL2);
  const rivalIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const short = i % 2 === 0;
    const id = vid(100 + i);
    // shorts get ~10k views, long videos ~2k; video 102 (short) and 103 (long) are outliers
    const views = short ? (i === 2 ? 120_000 : 10_000 + i * 100) : i === 3 ? 30_000 : 2_000 + i * 50;
    state.videos.set(id, mk(id, RIVAL, { title: `Rival ${short ? 'short' : 'video'} ${i}`, publishedAt: new Date(now - (i + 3) * 86400_000).toISOString(), duration: short ? 'PT40S' : 'PT9M', views, likes: Math.round(views / 20), comments: 10 }));
    rivalIds.push(id);
  }
  state.uploads.set(`UU${RIVAL.slice(2)}`, rivalIds);
  state.uploads.set(`UU${RIVAL2.slice(2)}`, []);
  state.threads.set(vid(1), [
    { id: 'UgxAAAAAAAAAAAAAAAAAAA1', snippet: { videoId: vid(1), totalReplyCount: 0, topLevelComment: { id: 'UgxAAAAAAAAAAAAAAAAAAA1', snippet: { videoId: vid(1), textOriginal: 'Where is the PLAN template?', authorDisplayName: '@sarasaves', authorChannelId: { value: 'UCsara000000000000000001' }, likeCount: 1, publishedAt: new Date(now - 5 * 60_000).toISOString(), updatedAt: new Date(now - 5 * 60_000).toISOString() } } } },
  ]);

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBuf = Buffer.concat(chunks);
    const raw = rawBuf.toString('utf8');
    let body: any = {};
    const ctype = String(req.headers['content-type'] ?? '');
    if (ctype.includes('application/json')) {
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
    } else if (ctype.includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
    const auth = String(req.headers.authorization ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const p = u.pathname;
    calls.push({ method: req.method ?? 'GET', path: p, query: u.searchParams, body: ctype.includes('json') || ctype.includes('form') ? body : { bytes: rawBuf.length }, token, headers: req.headers });
    const json = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    const gErr = (status: number, reason: string, message: string) => json(status, { error: { code: status, message, errors: [{ reason, domain: 'youtube', message }] } });

    // ---- files (an outside video link) ----
    if (p === '/files/video.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(state.file.length) });
      return res.end(state.file);
    }
    if (p === '/files/thumb.jpg') {
      const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 1)]);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(jpg.length) });
      return res.end(jpg);
    }

    // ---- OAuth ----
    if (p === '/token') {
      if (body.client_id !== state.clientId || body.client_secret !== state.clientSecret) return json(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      if (body.grant_type === 'authorization_code') {
        if (body.code !== 'good-code') return json(400, { error: 'invalid_grant', error_description: 'Bad Request' });
        const n = ++state.counter;
        const at = `ya29.access${n}`;
        const rt = `1//refresh${n}`;
        state.tokens.add(at);
        state.refreshTokens.add(rt);
        return json(200, { access_token: at, expires_in: 3599, refresh_token: rt, scope: 'https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/yt-analytics.readonly', token_type: 'Bearer' });
      }
      if (body.grant_type === 'refresh_token') {
        if (state.revokeRefresh || !state.refreshTokens.has(body.refresh_token)) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        const at = `ya29.access${++state.counter}`;
        state.tokens.add(at);
        return json(200, { access_token: at, expires_in: 3599, scope: 'https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/yt-analytics.readonly', token_type: 'Bearer' });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (p === '/revoke') {
      state.refreshTokens.delete(body.token);
      state.tokens.delete(body.token);
      return json(200, {});
    }

    // ---- auth for everything else ----
    const key = u.searchParams.get('key');
    const okAuth = (token && state.tokens.has(token) && !state.expireAllTokens) || key === ['AIza', 'FakeKeyForTestsOnly000000000000000'].join('');
    if (!okAuth && !p.startsWith('/upload/session/')) return gErr(401, 'authError', 'Invalid Credentials');
    const isOwner = !!token;

    // ---- resumable upload ----
    if (p === '/upload/youtube/v3/videos' && req.method === 'POST') {
      const parts = String(u.searchParams.get('part') ?? '');
      if (state.refusePaidPart && parts.includes('paidProductPlacementDetails')) return gErr(400, 'invalidPart', "Unknown part 'paidProductPlacementDetails'");
      if (u.searchParams.get('uploadType') !== 'resumable') return gErr(400, 'badRequest', 'use resumable');
      const id = `s${++state.counter}`;
      state.sessions.set(id, { resource: body, size: Number(req.headers['x-upload-content-length']), received: [], bytes: 0, query: u.searchParams });
      return json(200, {}, { Location: `${`http://127.0.0.1:${(server.address() as any).port}`}/upload/session/${id}` });
    }
    if (p.startsWith('/upload/session/') && req.method === 'PUT') {
      const s = state.sessions.get(p.split('/').pop()!);
      if (!s) return gErr(404, 'notFound', 'session not found');
      const range = String(req.headers['content-range'] ?? '');
      const finish = () => {
        const id = vid(500 + state.counter++);
        const r = s.resource;
        const v = {
          id,
          snippet: { ...r.snippet, channelId: OWN, publishedAt: new Date().toISOString(), liveBroadcastContent: 'none', thumbnails: {} },
          contentDetails: { duration: 'PT30S' },
          statistics: { viewCount: '0', likeCount: '0', commentCount: '0' },
          status: { ...r.status, uploadStatus: state.nextUploadStatus === 'rejected' ? 'rejected' : state.nextUploadStatus, rejectionReason: state.nextUploadStatus === 'rejected' ? 'duplicate' : undefined },
          processingDetails: { processingStatus: state.nextUploadStatus === 'processed' ? 'succeeded' : 'processing' },
          paidProductPlacementDetails: r.paidProductPlacementDetails,
        };
        state.videos.set(id, v);
        const up = state.uploads.get(`UU${OWN.slice(2)}`)!;
        up.unshift(id);
        (s as any).done = v;
        return json(200, v);
      };
      if (range.startsWith('bytes */')) {
        if ((s as any).done) return json(200, (s as any).done);
        res.writeHead(308, s.bytes ? { Range: `bytes=0-${s.bytes - 1}` } : {});
        return res.end();
      }
      if (state.failNextChunk > 0) {
        state.failNextChunk--;
        return gErr(503, 'backendError', 'Backend Error');
      }
      const m = range.match(/bytes (\d+)-(\d+)\/(\d+)/);
      if (!m || Number(m[1]) !== s.bytes || rawBuf.length !== Number(m[2]) - Number(m[1]) + 1) return gErr(400, 'badRequest', `bad range ${range} have ${s.bytes}`);
      s.received.push(rawBuf);
      s.bytes += rawBuf.length;
      if (s.bytes >= s.size) return finish();
      res.writeHead(308, { Range: `bytes=0-${s.bytes - 1}` });
      return res.end();
    }
    if (p === '/upload/youtube/v3/thumbnails/set') {
      const id = u.searchParams.get('videoId')!;
      if (!state.videos.has(id)) return gErr(404, 'videoNotFound', 'Video not found');
      state.thumbnails.set(id, rawBuf.length);
      return json(200, { items: [{ default: { url: 'https://i.ytimg.com/custom.jpg' } }] });
    }

    const api = p.replace(/^\/youtube\/v3/, '');
    // ---- channels ----
    if (api === '/channels') {
      let items: any[] = [];
      if (u.searchParams.get('mine') === 'true') items = [state.own];
      else if (u.searchParams.get('forHandle')) {
        const id = state.handles.get(String(u.searchParams.get('forHandle')).toLowerCase());
        items = id ? [state.channels.get(id)] : [];
      } else if (u.searchParams.get('id')) {
        items = String(u.searchParams.get('id')).split(',').map((id) => (id === OWN ? state.own : state.channels.get(id))).filter(Boolean);
      }
      return json(200, { items });
    }
    if (api === '/playlistItems' && req.method === 'GET') {
      const ids = state.uploads.get(String(u.searchParams.get('playlistId'))) ?? [];
      const max = Number(u.searchParams.get('maxResults') ?? 5);
      const start = Number(u.searchParams.get('pageToken') ?? 0);
      const page = ids.slice(start, start + max);
      return json(200, {
        items: page.map((id) => ({ snippet: { title: state.videos.get(id)?.snippet?.title, publishedAt: state.videos.get(id)?.snippet?.publishedAt }, contentDetails: { videoId: id } })),
        nextPageToken: start + max < ids.length ? String(start + max) : undefined,
      });
    }
    if (api === '/playlistItems' && req.method === 'POST') {
      const pl = state.playlists.find((x) => x.id === body.snippet?.playlistId);
      if (!pl) return gErr(404, 'playlistNotFound', 'Playlist not found');
      pl.items.push(body.snippet.resourceId.videoId);
      return json(200, { id: 'PLI1', snippet: body.snippet });
    }
    if (api === '/playlists') return json(200, { items: state.playlists.map((x) => ({ id: x.id, snippet: { title: x.title }, status: { privacyStatus: 'public' }, contentDetails: { itemCount: x.items.length } })) });
    if (api === '/videoCategories') return json(200, { items: [{ id: '22', snippet: { title: 'People & Blogs', assignable: true } }, { id: '27', snippet: { title: 'Education', assignable: true } }, { id: '18', snippet: { title: 'Short Movies', assignable: false } }] });
    if (api === '/videos' && req.method === 'GET') {
      const ids = String(u.searchParams.get('id') ?? '').split(',').filter(Boolean);
      return json(200, { items: ids.map((id) => state.videos.get(id)).filter(Boolean).map((v) => (isOwner ? v : { ...v, processingDetails: undefined })) });
    }
    if (api === '/videos' && req.method === 'PUT') {
      const v = state.videos.get(body.id);
      if (!v) return gErr(404, 'videoNotFound', 'Video not found');
      if (!body.snippet?.categoryId) return gErr(400, 'invalidCategoryId', 'categoryId required');
      v.snippet = { ...v.snippet, ...body.snippet };
      const { publishAt: _p, ...keep } = v.status;
      v.status = { ...keep, ...body.status, uploadStatus: v.status.uploadStatus }; // the status part is replaced
      return json(200, v);
    }
    if (api === '/videos' && req.method === 'DELETE') {
      state.videos.delete(String(u.searchParams.get('id')));
      res.writeHead(204);
      return res.end();
    }
    if (api === '/search') {
      if (u.searchParams.get('type') === 'channel') return json(200, { items: [{ id: { kind: 'youtube#channel', channelId: RIVAL }, snippet: { channelId: RIVAL } }, { id: { channelId: OWN }, snippet: { channelId: OWN } }] });
      return json(200, { items: [{ id: { videoId: vid(101) }, snippet: { channelId: RIVAL } }, { id: { videoId: 'x' }, snippet: { channelId: RIVAL2 } }] });
    }

    // ---- comments ----
    if (api === '/commentThreads' && req.method === 'GET') {
      if (u.searchParams.get('moderationStatus') === 'heldForReview') return json(200, { items: state.held });
      if (u.searchParams.get('allThreadsRelatedToChannelId')) {
        const all = [...state.threads.values()].flat().sort((a, b) => String(b.snippet.topLevelComment.snippet.publishedAt).localeCompare(a.snippet.topLevelComment.snippet.publishedAt));
        return json(200, { items: all });
      }
      return json(200, { items: state.threads.get(String(u.searchParams.get('videoId'))) ?? [] });
    }
    if (api === '/commentThreads' && req.method === 'POST') {
      const videoId = body.snippet?.videoId;
      if (!state.videos.has(videoId)) return gErr(404, 'videoNotFound', 'Video not found');
      const id = `UgyOWN${String(++state.counter).padStart(16, '0')}`;
      const t = { id, snippet: { videoId, totalReplyCount: 0, topLevelComment: { id, snippet: { videoId, textOriginal: body.snippet.topLevelComment.snippet.textOriginal, authorDisplayName: '@moneydatesclub', authorChannelId: { value: OWN }, publishedAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } } };
      state.threads.set(videoId, [t, ...(state.threads.get(videoId) ?? [])]);
      return json(200, t);
    }
    if (api === '/comments' && req.method === 'POST') {
      const parent = body.snippet?.parentId;
      if (!parent || parent.includes('.')) return gErr(400, 'invalidParentId', 'parentId must be a top-level comment');
      return json(200, { id: `${parent}.reply${++state.counter}`, snippet: { parentId: parent, textOriginal: body.snippet.textOriginal, authorChannelId: { value: OWN } } });
    }
    if (api === '/comments/setModerationStatus') {
      state.moderation.push({ ids: String(u.searchParams.get('id')), status: String(u.searchParams.get('moderationStatus')), ban: u.searchParams.get('banAuthor') === 'true' });
      res.writeHead(204);
      return res.end();
    }
    if (api === '/comments' && req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }

    // ---- analytics ----
    if (p === '/analytics/v2/reports') {
      const dims = String(u.searchParams.get('dimensions') ?? '').split(',').filter(Boolean);
      const mets = String(u.searchParams.get('metrics') ?? '').split(',').filter(Boolean);
      if (mets.some((m) => m.startsWith('videoThumbnail'))) return gErr(400, 'badRequest', 'Unknown identifier (videoThumbnailImpressions) given in field parameters.metrics.');
      const filterVideo = String(u.searchParams.get('filters') ?? '').match(/video==([A-Za-z0-9_-]+)/)?.[1];
      const val = (m: string, k: number) => (m === 'averageViewPercentage' ? 41.5 : m === 'averageViewDuration' ? 18 : m === 'viewerPercentage' ? 25 : m === 'audienceWatchRatio' ? 1 - k * 0.1 : m === 'relativeRetentionPerformance' ? 0.6 : 100 + k);
      let keys: any[][] = [[]];
      if (dims[0] === 'day') {
        const days = [0, 1, 2, 3, 4].map((d) => new Date(now - (4 - d + 3) * 86400_000).toISOString().slice(0, 10));
        keys = dims.includes('creatorContentType') ? days.flatMap((d) => [[d, 'SHORTS'], [d, 'VIDEO_ON_DEMAND']]) : days.map((d) => [d]);
      } else if (dims[0] === 'video') {
        keys = [[vid(1), 'SHORTS'], [vid(2), 'VIDEO_ON_DEMAND']].map((k) => (dims.includes('creatorContentType') ? k : [k[0]]));
      } else if (dims[0] === 'ageGroup') keys = [['age18-24', 'female'], ['age25-34', 'male']];
      else if (dims[0] === 'country') keys = [['US'], ['IN'], ['QA']];
      else if (dims[0] === 'insightTrafficSourceType') keys = [['SHORTS'], ['YT_SEARCH'], ['SUBSCRIBER']];
      else if (dims[0] === 'subscribedStatus') keys = [['SUBSCRIBED'], ['UNSUBSCRIBED']];
      else if (dims[0] === 'elapsedVideoTimeRatio') {
        if (!filterVideo) return gErr(400, 'badRequest', 'retention needs a video filter');
        keys = [[0.01], [0.5], [1]];
      }
      const rows = keys.map((k, i) => [...k, ...mets.map((m) => val(m, i))]);
      return json(200, { kind: 'youtubeAnalytics#resultTable', columnHeaders: [...dims, ...mets].map((n) => ({ name: n })), rows });
    }

    return gErr(404, 'notFound', `mock has no ${req.method} ${p}`);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    calls,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export const MOCK_IDS = { OWN, RIVAL, RIVAL2, vid };

if (process.argv[1]?.endsWith('mock-youtube.ts')) {
  startMockYouTube(Number(process.argv[2] ?? 4700)).then((m) => console.log(`mock YouTube at ${m.url}`));
}
