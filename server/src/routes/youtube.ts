import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../util/errors.js';
import { clearYouTubeApp, getYouTubeApp, saveYouTubeApp, urls } from '../settings.js';
import { SCOPES } from '../youtubeApi.js';
import * as yt from '../services/youtube.js';
import * as ytPosts from '../services/youtubePosts.js';
import * as ytInsights from '../services/youtubeInsights.js';
import * as ytComments from '../services/youtubeComments.js';

/** YouTube endpoints under /api/v1. Registered from apiRoutes, so login, workspace and CSRF checks apply. */
export function youtubeApiRoutes(
  app: FastifyInstance,
  h: { ownerOnly: (req: FastifyRequest) => Promise<void>; isClient: (req: FastifyRequest) => boolean },
) {
  const uuid = z.string().uuid();
  const id = (req: FastifyRequest, name = 'id') => {
    const v = uuid.safeParse((req.params as any)[name]);
    if (!v.success) throw new HttpError(404, 'Not found');
    return v.data;
  };
  const q = (req: FastifyRequest) => (req.query ?? {}) as Record<string, string | undefined>;
  const body = (req: FastifyRequest) => (req.body ?? {}) as any;
  const optUuid = (v?: string) => {
    if (!v) return undefined;
    if (!uuid.safeParse(v).success) throw new HttpError(400, 'Invalid id');
    return v;
  };
  const videoId = (req: FastifyRequest, name = 'video') => {
    const v = String((req.params as any)[name] ?? '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(v)) throw new HttpError(404, 'Not found');
    return v;
  };
  const commentId = (req: FastifyRequest) => {
    const v = String((req.params as any).comment ?? '');
    if (!/^[A-Za-z0-9_.-]{10,120}$/.test(v)) throw new HttpError(404, 'Not found');
    return v;
  };

  // ---- app settings (owner) ----
  app.get('/settings/youtube-app', async (req) => {
    const a = await getYouTubeApp();
    const u = urls();
    const owner = !h.isClient(req);
    return {
      configured: !!a,
      client_id: a && owner ? a.clientId : null,
      has_api_key: !!a?.apiKey,
      daily_budget: a?.dailyBudget ?? 8000,
      redirect_uri: u.youtubeRedirectUrl,
      javascript_origin: new URL(u.youtubeRedirectUrl).origin,
      privacy_url: u.privacyUrl,
      terms_url: u.termsUrl,
      scopes: SCOPES,
      quota: await yt.quotaSummary(),
    };
  });
  app.put('/settings/youtube-app', { preHandler: h.ownerOnly }, async (req) => {
    const b = body(req);
    const clientId = String(b.client_id ?? '').trim();
    if (!/^[0-9]{5,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/.test(clientId)) {
      throw new HttpError(400, 'Client ID should look like 1234567890-abc123.apps.googleusercontent.com (Google Cloud > Google Auth Platform > Clients)');
    }
    const secret = b.client_secret ? String(b.client_secret).trim() : undefined;
    if (secret !== undefined && !/^[A-Za-z0-9_\-]{20,80}$/.test(secret)) throw new HttpError(400, 'Client secret looks wrong (it usually starts with GOCSPX-)');
    let apiKey: string | null | undefined;
    if (b.api_key === '' || b.api_key === null) apiKey = null;
    else if (b.api_key) {
      apiKey = String(b.api_key).trim();
      if (!/^AIza[A-Za-z0-9_\-]{30,40}$/.test(apiKey)) throw new HttpError(400, 'API key looks wrong (Google API keys start with AIza)');
    }
    const budget = b.daily_budget === undefined ? undefined : Number(b.daily_budget);
    if (budget !== undefined && (!Number.isInteger(budget) || budget < 500 || budget > 1_000_000)) throw new HttpError(400, 'Daily budget should be a whole number of units between 500 and 1,000,000');
    const existing = await getYouTubeApp();
    if (!existing && !secret) throw new HttpError(400, 'Client secret is required');
    await saveYouTubeApp({ clientId, clientSecret: secret, apiKey, dailyBudget: budget });
    return { configured: true, client_id: clientId };
  });
  app.delete('/settings/youtube-app', { preHandler: h.ownerOnly }, async () => {
    await clearYouTubeApp();
    return { ok: true };
  });
  app.get('/youtube/quota', async () => yt.quotaSummary());

  // ---- channels ----
  app.get('/youtube/channels', async () => yt.listChannels());
  app.post('/youtube/channels/:id/sync', async (req) => yt.syncChannel(id(req)));
  app.patch('/youtube/channels/:id', async (req) => yt.updateChannel(id(req), body(req)));
  app.delete('/youtube/channels/:id', async (req) => yt.deleteChannel(id(req)));
  app.get('/youtube/channels/:id/playlists', async (req) => yt.listPlaylists(id(req)));
  app.get('/youtube/categories', async (req) => yt.listCategories(q(req).region ?? 'US'));

  // ---- posts ----
  app.get('/youtube/posts', async (req) => {
    const x = q(req);
    return ytPosts.listYouTubePosts({ channelId: optUuid(x.channel_id), status: x.status || undefined, from: x.from, to: x.to, limit: x.limit ? Number(x.limit) : undefined });
  });
  app.post('/youtube/posts', async (req) => ytPosts.createYouTubePost({ ...body(req), source: 'manual' }));
  app.get('/youtube/posts/:id', async (req) => ytPosts.getYouTubePost(id(req)));
  app.patch('/youtube/posts/:id', async (req) => ytPosts.updateYouTubePost(id(req), body(req)));
  app.post('/youtube/posts/:id/cancel', async (req) => ytPosts.cancelYouTubePost(id(req)));
  app.post('/youtube/posts/:id/retry', async (req) => ytPosts.retryYouTubePost(id(req), body(req).scheduled_at));
  app.put('/youtube/posts/:id/first-comment', async (req) => ytPosts.setYouTubeFirstComment(id(req), body(req).text ?? null));
  app.delete('/youtube/posts/:id', async (req) => ytPosts.deleteYouTubePost(id(req), { fromYouTube: q(req).from_youtube === 'true' }));

  // ---- insights ----
  app.get('/youtube/channels/:id/insights', async (req) =>
    ytInsights.channelInsights(id(req), { days: q(req).days ? Number(q(req).days) : undefined, refresh: q(req).refresh === 'true' }));
  app.get('/youtube/channels/:id/videos', async (req) =>
    ytInsights.listVideoInsights(id(req), { limit: q(req).limit ? Number(q(req).limit) : undefined, sort: q(req).sort, type: q(req).type, refresh: q(req).refresh === 'true' }));
  app.get('/youtube/channels/:id/videos/:video', async (req) => ytInsights.videoInsights(id(req), videoId(req), { refresh: q(req).refresh === 'true' }));

  // ---- comments ----
  app.get('/youtube/comments', async (req) => {
    const x = q(req);
    const mod = x.moderation && ['published', 'heldForReview', 'likelySpam', 'rejected'].includes(x.moderation) ? x.moderation : undefined;
    return ytComments.listRecentComments({ channelId: optUuid(x.channel_id), videoId: x.video_id || undefined, limit: x.limit ? Number(x.limit) : undefined, unanswered: x.unanswered === 'true', moderation: mod });
  });
  app.post('/youtube/channels/:id/comments/check', async (req) => ytComments.checkCommentsNow(id(req)));
  app.post('/youtube/channels/:id/videos/:video/comments/fetch', async (req) => ytComments.fetchVideoComments(id(req), videoId(req), { limit: body(req).limit, held: !!body(req).held }));
  app.post('/youtube/channels/:id/videos/:video/comments', async (req) => ytComments.commentOnVideo(id(req), videoId(req), body(req).text));
  app.post('/youtube/channels/:id/comments/:comment/reply', async (req) => ytComments.replyToComment(id(req), commentId(req), body(req).text));
  app.post('/youtube/channels/:id/comments/:comment/moderate', async (req) => {
    const action = String(body(req).action ?? '');
    if (!(ytComments.MODERATION_ACTIONS as readonly string[]).includes(action)) throw new HttpError(400, `action must be one of ${ytComments.MODERATION_ACTIONS.join(', ')}`);
    return ytComments.moderateComment(id(req), commentId(req), action as ytComments.ModerationAction);
  });

  // ---- comment auto-replies ----
  app.get('/youtube/automations', async (req) => ytComments.listAutomations(optUuid(q(req).channel_id)));
  app.post('/youtube/automations', async (req) => ytComments.createAutomation(body(req)));
  app.get('/youtube/automations/:id', async (req) => ytComments.getAutomation(id(req)));
  app.patch('/youtube/automations/:id', async (req) => ytComments.updateAutomation(id(req), body(req)));
  app.delete('/youtube/automations/:id', async (req) => ytComments.deleteAutomation(id(req)));
}
