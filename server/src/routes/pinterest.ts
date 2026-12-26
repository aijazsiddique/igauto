import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../util/errors.js';
import { clearPinterestApp, getPinterestApp, savePinterestApp, urls } from '../settings.js';
import * as pinterest from '../services/pinterest.js';
import * as trends from '../services/pinterestTrends.js';
import * as pinAnalytics from '../services/pinterestAnalytics.js';
import * as pinAi from '../services/pinterestAi.js';
import { sql } from '../db.js';
import { requireWs } from '../context.js';
import { PINTEREST_SCOPES } from '../pinterestApi.js';

/** Pinterest endpoints under /api/v1/pinterest. Registered from apiRoutes, so login, workspace and CSRF checks apply. */
export function pinterestApiRoutes(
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

  // ---- app settings (owner) ----
  app.get('/settings/pinterest-app', async (req) => {
    const p = await getPinterestApp();
    const u = urls();
    return {
      configured: !!p,
      app_id: p && !h.isClient(req) ? p.appId : null,
      redirect_uri: u.pinterestRedirectUrl,
      privacy_url: u.privacyUrl,
      terms_url: u.termsUrl,
      scopes: PINTEREST_SCOPES,
    };
  });
  app.put('/settings/pinterest-app', { preHandler: h.ownerOnly }, async (req) => {
    const b = body(req);
    const appId = String(b.app_id ?? '').trim();
    if (!/^\d{4,25}$/.test(appId)) throw new HttpError(400, 'App ID should be the number shown as "App id" on your Pinterest app page');
    const secret = b.app_secret ? String(b.app_secret).trim() : undefined;
    if (secret !== undefined && !/^[A-Za-z0-9_\-]{16,128}$/.test(secret)) throw new HttpError(400, 'App secret key looks wrong (copy it from your Pinterest app page)');
    await savePinterestApp(appId, secret);
    return { configured: true, app_id: appId };
  });
  app.delete('/settings/pinterest-app', { preHandler: h.ownerOnly }, async () => {
    await clearPinterestApp();
    return { ok: true };
  });

  // ---- accounts & boards ----
  app.get('/pinterest/accounts', async () => pinterest.listPinterestAccounts());
  app.post('/pinterest/accounts/sandbox-token', async (req) => pinterest.publicPinterestAccount(await pinterest.connectSandboxToken(body(req).token)));
  app.post('/pinterest/accounts/:id/sync', async (req) => pinterest.syncPinterestAccount(id(req)));
  app.patch('/pinterest/accounts/:id', async (req) => pinterest.updatePinterestAccount(id(req), body(req)));
  app.delete('/pinterest/accounts/:id', async (req) => pinterest.deletePinterestAccount(id(req)));
  app.get('/pinterest/accounts/:id/boards', async (req) => pinterest.listBoards(id(req), { refresh: q(req).refresh === 'true' }));
  app.post('/pinterest/accounts/:id/boards', async (req) => pinterest.createBoard(id(req), body(req)));

  // ---- Pins ----
  app.get('/pinterest/pins', async (req) => {
    const x = q(req);
    return pinterest.listPins({ accountId: optUuid(x.account_id), status: x.status || undefined, from: x.from, to: x.to, limit: x.limit ? Number(x.limit) : undefined });
  });
  app.get('/pinterest/calendar', async (req) => pinterest.calendar({ month: String(q(req).month ?? ''), tz: q(req).tz, accountId: optUuid(q(req).account_id) }));
  app.post('/pinterest/pins', async (req) => pinterest.createPin(body(req)));
  app.get('/pinterest/pins/:id', async (req) => pinterest.getPin(id(req)));
  app.patch('/pinterest/pins/:id', async (req) => pinterest.updatePin(id(req), body(req)));
  app.post('/pinterest/pins/:id/cancel', async (req) => pinterest.cancelPin(id(req)));
  app.post('/pinterest/pins/:id/retry', async (req) => pinterest.retryPin(id(req)));
  app.delete('/pinterest/pins/:id', async (req) => pinterest.deletePin(id(req), { onPinterest: q(req).on_pinterest === 'true' }));

  // ---- trends ----
  app.get('/pinterest/trends/options', async () => trends.TREND_OPTIONS);
  app.post('/pinterest/trends/search', async (req) => trends.researchTrends(body(req)));
  app.post('/pinterest/trends/featured', async (req) => trends.featuredTopics(body(req)));
  app.get('/pinterest/trends/trackers', async () => trends.listTrackers());
  app.post('/pinterest/trends/trackers', async (req) => trends.createTracker(body(req)));
  app.get('/pinterest/trends/trackers/:id', async (req) => trends.getTracker(id(req)));
  app.patch('/pinterest/trends/trackers/:id', async (req) => trends.updateTracker(id(req), body(req)));
  app.delete('/pinterest/trends/trackers/:id', async (req) => trends.deleteTracker(id(req)));
  app.post('/pinterest/trends/trackers/:id/capture', async (req) => trends.captureNow(id(req)));
  app.get('/pinterest/trends/trackers/:id/keywords', async (req) => {
    const f = q(req).filter;
    return trends.trackerKeywords(id(req), {
      days: q(req).days ? Number(q(req).days) : undefined,
      filter: f === 'new' || f === 'rising' || f === 'climbing' ? f : 'all',
    });
  });
  app.get('/pinterest/trends/trackers/:id/history', async (req) => trends.keywordHistory(id(req), String(q(req).keyword ?? '')));

  // ---- AI Pin writer ----
  app.post('/pinterest/ai/write', async (req) => pinAi.writePinCopy(body(req)));
  app.get('/pinterest/ai/scripts', async () =>
    sql`SELECT id, title, status, created_at FROM content_ideas WHERE workspace_id = ${requireWs()}
      AND status IN ('ready', 'planned', 'posted') ORDER BY created_at DESC LIMIT 100`);

  // ---- analytics ----
  app.get('/pinterest/analytics', async (req) => pinAnalytics.getAnalytics({ accountId: optUuid(q(req).account_id), days: q(req).days ? Number(q(req).days) : undefined }));
  app.post('/pinterest/accounts/:id/analytics/refresh', async (req) => pinAnalytics.refreshAnalytics(id(req)));
}
