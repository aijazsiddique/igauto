import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../util/errors.js';
import { clearTikTokApp, getTikTokApp, saveTikTokApp, urls } from '../settings.js';
import * as tiktok from '../services/tiktok.js';
import * as ttPosts from '../services/tiktokPosts.js';
import * as ttInsights from '../services/tiktokInsights.js';
import * as ttComments from '../services/tiktokComments.js';
import '../services/tiktokWebhooks.js';

/** TikTok endpoints under /api/v1. Registered from apiRoutes, so login, workspace and CSRF checks apply. */
export function tiktokApiRoutes(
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
  const postId = (req: FastifyRequest, name: string) => {
    const v = String((req.params as any)[name] ?? '');
    if (!/^\d{5,25}$/.test(v)) throw new HttpError(404, 'Not found');
    return v;
  };

  // ---- app settings (owner) ----
  app.get('/settings/tiktok-app', async (req) => {
    const t = await getTikTokApp();
    const u = urls();
    const owner = !h.isClient(req);
    return {
      configured: !!t,
      has_auth_url: !!t?.authUrl,
      app_id: t && owner ? t.appId : null,
      auth_url: t && owner ? t.authUrl : null,
      redirect_uri: u.tiktokRedirectUrl,
      webhook_url: u.tiktokWebhookUrl,
      media_prefix: u.tiktokMediaPrefix,
      privacy_url: u.privacyUrl,
      terms_url: u.termsUrl,
      scopes: tiktok.WANTED_SCOPES,
      media_property: t?.mediaProperty ? { status: t.mediaProperty.status, url: t.mediaProperty.url, checked_at: t.mediaProperty.checked_at, message: t.mediaProperty.message ?? null } : null,
      webhooks: t?.webhooks ?? {},
    };
  });
  app.put('/settings/tiktok-app', { preHandler: h.ownerOnly }, async (req) => {
    const b = body(req);
    const appId = String(b.app_id ?? '').trim();
    if (!/^\d{6,25}$/.test(appId)) throw new HttpError(400, 'App ID should be the number shown as "App ID" on your TikTok for Business app page');
    const secret = b.secret ? String(b.secret).trim() : undefined;
    if (secret !== undefined && !/^[A-Za-z0-9_\-]{16,128}$/.test(secret)) throw new HttpError(400, 'Secret looks wrong (copy it from My Apps > App Detail > Basic Information)');
    const authUrl = b.auth_url ? tiktok.checkAuthUrl(String(b.auth_url)) : b.auth_url === '' ? null : undefined;
    const existing = await getTikTokApp();
    if (!existing && !secret) throw new HttpError(400, 'Secret is required');
    await saveTikTokApp({ appId, secret, authUrl });
    return { configured: true, app_id: appId };
  });
  app.delete('/settings/tiktok-app', { preHandler: h.ownerOnly }, async () => {
    await clearTikTokApp();
    return { ok: true };
  });
  app.post('/settings/tiktok-app/verify-media', { preHandler: h.ownerOnly }, async () => tiktok.verifyMediaAddress());
  app.post('/settings/tiktok-app/webhooks', { preHandler: h.ownerOnly }, async () => tiktok.registerWebhooks());

  // ---- accounts ----
  app.get('/tiktok/accounts', async () => tiktok.listTikTokAccounts());
  app.post('/tiktok/accounts/:id/sync', async (req) => tiktok.syncTikTokAccount(id(req)));
  app.patch('/tiktok/accounts/:id', async (req) => tiktok.updateTikTokAccount(id(req), body(req)));
  app.delete('/tiktok/accounts/:id', async (req) => tiktok.deleteTikTokAccount(id(req)));
  app.get('/tiktok/accounts/:id/publish-settings', async (req) => tiktok.publishSettings(id(req)));

  // ---- posts ----
  app.get('/tiktok/posts', async (req) => {
    const x = q(req);
    return ttPosts.listTikTokPosts({ accountId: optUuid(x.account_id), status: x.status || undefined, from: x.from, to: x.to, limit: x.limit ? Number(x.limit) : undefined });
  });
  app.post('/tiktok/posts', async (req) => ttPosts.createTikTokPost({ ...body(req), source: 'manual' }));
  app.get('/tiktok/posts/:id', async (req) => ttPosts.getTikTokPost(id(req)));
  app.patch('/tiktok/posts/:id', async (req) => ttPosts.updateTikTokPost(id(req), body(req)));
  app.post('/tiktok/posts/:id/cancel', async (req) => ttPosts.cancelTikTokPost(id(req)));
  app.post('/tiktok/posts/:id/retry', async (req) => ttPosts.retryTikTokPost(id(req), body(req).scheduled_at));
  app.put('/tiktok/posts/:id/first-comment', async (req) => ttPosts.setTikTokFirstComment(id(req), body(req).text ?? null));
  app.delete('/tiktok/posts/:id', async (req) => ttPosts.deleteTikTokPost(id(req)));

  // ---- insights ----
  app.get('/tiktok/accounts/:id/insights', async (req) =>
    ttInsights.accountInsights(id(req), { days: q(req).days ? Number(q(req).days) : undefined, refresh: q(req).refresh === 'true' }));
  app.get('/tiktok/accounts/:id/videos', async (req) =>
    ttInsights.listVideoInsights(id(req), { limit: q(req).limit ? Number(q(req).limit) : undefined, sort: q(req).sort, refresh: q(req).refresh === 'true' }));
  app.get('/tiktok/accounts/:id/videos/:item', async (req) => ttInsights.videoInsights(id(req), postId(req, 'item'), { refresh: q(req).refresh === 'true' }));

  // ---- comments ----
  app.get('/tiktok/comments', async (req) => {
    const x = q(req);
    return ttComments.listRecentComments({ accountId: optUuid(x.account_id), videoId: x.video_id || undefined, limit: x.limit ? Number(x.limit) : undefined, unanswered: x.unanswered === 'true' });
  });
  app.post('/tiktok/accounts/:id/videos/:item/comments/fetch', async (req) => ttComments.fetchVideoComments(id(req), postId(req, 'item'), { limit: body(req).limit }));
  app.post('/tiktok/accounts/:id/videos/:item/comments', async (req) => ttComments.commentOnPost(id(req), postId(req, 'item'), body(req).text));
  app.post('/tiktok/accounts/:id/comments/:comment/reply', async (req) => ttComments.replyToComment(id(req), postId(req, 'comment'), body(req).text, body(req).video_id));
  app.post('/tiktok/accounts/:id/comments/:comment/moderate', async (req) => {
    const action = String(body(req).action ?? '');
    if (!['hide', 'unhide', 'delete', 'like', 'unlike'].includes(action)) throw new HttpError(400, 'action must be hide, unhide, delete, like or unlike');
    return ttComments.moderateComment(id(req), postId(req, 'comment'), action as any, body(req).video_id);
  });

  // ---- comment auto-replies ----
  app.get('/tiktok/automations', async (req) => ttComments.listAutomations(optUuid(q(req).account_id)));
  app.post('/tiktok/automations', async (req) => ttComments.createAutomation(body(req)));
  app.get('/tiktok/automations/:id', async (req) => ttComments.getAutomation(id(req)));
  app.patch('/tiktok/automations/:id', async (req) => ttComments.updateAutomation(id(req), body(req)));
  app.delete('/tiktok/automations/:id', async (req) => ttComments.deleteAutomation(id(req)));
}
