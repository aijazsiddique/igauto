import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sql } from '../db.js';
import { randomToken } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { assertPublicUrl } from '../util/net.js';
import { getMetaApp, rotateVerifyToken, saveMetaApp, urls } from '../settings.js';
import { currentUser } from './public.js';
import { createApiKey, createUser, listApiKeys, publicUser, revokeApiKey, verifyApiKey } from '../services/auth.js';
import * as accounts from '../services/accounts.js';
import * as contacts from '../services/contacts.js';
import * as messaging from '../services/messaging.js';
import * as flows from '../services/flows.js';
import * as automations from '../services/automations.js';
import * as broadcasts from '../services/broadcasts.js';
import * as posts from '../services/posts.js';
import * as insights from '../services/insights.js';
import * as postInsights from '../services/postInsights.js';
import * as media from '../services/media.js';
import * as postMedia from '../services/postMedia.js';
import { OUTGOING_EVENT_TYPES, emit } from '../services/events.js';
import { enqueue } from '../jobs.js';
import * as competitors from '../services/competitors.js';
import * as apify from '../services/apify.js';
import * as ai from '../services/ai.js';
import * as aiAgent from '../services/aiAgent.js';
import * as ideas from '../services/ideas.js';
import * as sales from '../services/sales.js';
import * as giveaways from '../services/giveaways.js';
import * as workspaces from '../services/workspaces.js';
import * as abtests from '../services/abtests.js';
import { pinterestApiRoutes } from './pinterest.js';
import { tiktokApiRoutes } from './tiktok.js';
import { youtubeApiRoutes } from './youtube.js';
import { RequestContext, accountInWs, inWs, mainWorkspaceId, requireWs, runWithContext } from '../context.js';

export type Principal =
  | { kind: 'user'; userId: string; role: string; workspaceId: string | null }
  | { kind: 'api_key'; keyId: string; workspaceId: string };

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
    ctx?: RequestContext;
  }
}

export async function resolvePrincipal(req: FastifyRequest): Promise<Principal | null> {
  const auth = String(req.headers.authorization ?? '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const key = await verifyApiKey(auth.slice(7).trim());
    return key ? { kind: 'api_key', keyId: key.id, workspaceId: key.workspace_id } : null;
  }
  const user = await currentUser(req);
  return user ? { kind: 'user', userId: user.id, role: user.role, workspaceId: user.workspace_id ?? null } : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Which workspace a request works in: an API key's own, a client user's own, or the one an agency user picked. */
export async function contextFor(p: Principal, requested?: string | null): Promise<RequestContext> {
  if (p.kind === 'api_key') return { workspaceId: p.workspaceId, agency: false, apiKeyId: p.keyId, role: 'api' };
  if (p.workspaceId) return { workspaceId: p.workspaceId, agency: false, userId: p.userId, role: p.role };
  let ws = await mainWorkspaceId();
  if (requested && UUID_RE.test(requested)) {
    const [w] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${requested}`;
    if (w) ws = w.id;
  }
  return { workspaceId: ws, agency: true, userId: p.userId, role: p.role };
}

const uuid = z.string().uuid();
function id(req: FastifyRequest, name = 'id'): string {
  const v = (req.params as any)[name];
  const p = uuid.safeParse(v);
  if (!p.success) throw new HttpError(404, 'Not found');
  return p.data;
}

function q(req: FastifyRequest): Record<string, string | undefined> {
  return (req.query ?? {}) as any;
}

function body<T = any>(req: FastifyRequest): T {
  return (req.body ?? {}) as T;
}

function optUuid(v: string | undefined): string | undefined {
  if (!v) return undefined;
  if (!uuid.safeParse(v).success) throw new HttpError(400, 'Invalid id');
  return v;
}

export async function apiRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const p = await resolvePrincipal(req);
    if (!p) return reply.code(401).send({ error: 'Unauthorized' });
    // CSRF: cookie-authenticated writes must come from our SPA (custom header cannot be sent cross-site without CORS)
    if (p.kind === 'user' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'igauto') {
      return reply.code(403).send({ error: 'Missing X-Requested-With header' });
    }
    req.principal = p;
    // The app sends the picked workspace as a header; plain links (downloads) carry it as ?workspace=
    req.ctx = await contextFor(p, String(req.headers['x-workspace'] ?? (req.query as any)?.workspace ?? '') || null);
  });

  // Every handler runs inside its request's workspace
  app.addHook('onRoute', (route) => {
    const h = route.handler as any;
    route.handler = function (this: any, req: FastifyRequest, reply: FastifyReply) {
      return runWithContext(req.ctx!, () => h.call(this, req, reply));
    } as any;
  });

  const ownerOnly = async (req: FastifyRequest) => {
    if (req.principal?.kind !== 'user' || req.principal.role !== 'owner' || req.principal.workspaceId) throw new HttpError(403, 'Only the owner can do this');
  };
  /** Owner and team members of the agency (not client logins, not API keys) */
  const agencyOnly = async (req: FastifyRequest) => {
    if (req.principal?.kind !== 'user' || req.principal.workspaceId) throw new HttpError(403, 'Only the agency team can see this');
  };
  /** The owner, or a client in their own workspace */
  const ownerOrClient = async (req: FastifyRequest) => {
    const p = req.principal;
    if (p?.kind !== 'user' || !(p.role === 'owner' || p.role === 'client')) throw new HttpError(403, 'Only the owner can do this');
  };
  const isClient = (req: FastifyRequest) => req.principal?.kind !== 'user' || !!req.principal.workspaceId;

  pinterestApiRoutes(app, { ownerOnly, isClient });
  tiktokApiRoutes(app, { ownerOnly, isClient });
  youtubeApiRoutes(app, { ownerOnly, isClient });

  // ---------------- Settings ----------------
  app.get('/settings', async (req) => {
    const meta = await getMetaApp();
    return {
      meta_app: !meta ? null : isClient(req) ? { configured: true, login_config_id: meta.loginConfigId ? 'set' : null } : { app_id: meta.appId, has_secret: true, verify_token: meta.verifyToken, login_config_id: meta.loginConfigId },
      urls: urls(),
      webhook_fields: accounts.WEBHOOK_FIELDS,
      outgoing_event_types: [...OUTGOING_EVENT_TYPES, 'flow.started', 'flow.button_clicked', 'automation.failed', 'comment.replied', '*'],
    };
  });

  app.put('/settings/meta-app', { preHandler: ownerOnly }, async (req) => {
    const b = body(req);
    const appId = String(b.app_id ?? '').trim();
    if (!/^\d{5,25}$/.test(appId)) throw new HttpError(400, 'App ID should be the numeric app ID from your Meta app dashboard');
    const secret = b.app_secret ? String(b.app_secret).trim() : undefined;
    if (secret !== undefined && !/^[a-f0-9]{16,64}$/i.test(secret)) throw new HttpError(400, 'App secret looks wrong (expected a hex string)');
    let configId: string | null | undefined;
    if (b.login_config_id !== undefined) {
      configId = String(b.login_config_id ?? '').trim() || null;
      if (configId && !/^\d{5,25}$/.test(configId)) throw new HttpError(400, 'Login configuration ID should be the number shown as "Configuration ID" in your Meta app');
    }
    await saveMetaApp(appId, secret, configId);
    const meta = await getMetaApp();
    return { app_id: meta!.appId, has_secret: true, verify_token: meta!.verifyToken, login_config_id: meta!.loginConfigId };
  });

  app.post('/settings/verify-token/rotate', { preHandler: ownerOnly }, async () => ({ verify_token: await rotateVerifyToken() }));

  // ---------------- Users ----------------
  app.get('/users', async (req) => {
    const p = req.principal!;
    const rows = p.kind === 'user' && !p.workspaceId
      ? await sql`SELECT * FROM users WHERE workspace_id IS NULL ORDER BY created_at`
      : await sql`SELECT * FROM users WHERE workspace_id = ${requireWs()} ORDER BY created_at`;
    return rows.map((u: any) => publicUser(u));
  });
  app.post('/users', { preHandler: ownerOnly }, async (req) => {
    const b = body(req);
    const u = await createUser(String(b.email ?? ''), String(b.password ?? ''), String(b.name ?? ''), b.role === 'owner' ? 'owner' : 'member', null);
    return publicUser(u);
  });
  app.delete('/users/:id', { preHandler: ownerOnly }, async (req) => {
    const uid = id(req);
    if (req.principal?.kind === 'user' && req.principal.userId === uid) throw new HttpError(400, 'You cannot delete yourself');
    await sql`DELETE FROM users WHERE id = ${uid}`;
    return { ok: true };
  });
  app.get('/me', async (req) => {
    const ws = await workspaces.getWorkspace(requireWs());
    const current = { id: ws.id, name: ws.name, is_main: ws.is_main, allow_apify: ws.allow_apify };
    if (req.principal?.kind !== 'user') return { api_key: true, workspace: current };
    const [u] = await sql`SELECT * FROM users WHERE id = ${req.principal.userId}`;
    const agency = !req.principal.workspaceId;
    return {
      ...publicUser(u as any),
      agency,
      workspace: current,
      workspaces: agency ? (await workspaces.listWorkspaces()).map((w: any) => ({ id: w.id, name: w.name, is_main: w.is_main })) : [current],
    };
  });

  // ---------------- Workspaces ----------------
  app.get('/workspaces', async (req) => workspaces.listWorkspaces(isClient(req) ? requireWs() : null));
  app.post('/workspaces', { preHandler: ownerOnly }, async (req) => workspaces.createWorkspace(body(req)));
  app.patch('/workspaces/:id', { preHandler: ownerOnly }, async (req) => workspaces.updateWorkspace(id(req), body(req)));
  app.delete('/workspaces/:id', { preHandler: ownerOnly }, async (req) => workspaces.deleteWorkspace(id(req), String(body(req).confirm_name ?? q(req).confirm_name ?? '')));
  app.get('/workspaces/:id/users', { preHandler: ownerOnly }, async (req) => workspaces.listWorkspaceUsers(id(req)));
  app.post('/workspaces/:id/users', { preHandler: ownerOnly }, async (req) => workspaces.addWorkspaceUser(id(req), body(req)));

  // ---------------- API keys ----------------
  app.get('/api-keys', { preHandler: ownerOrClient }, async () => listApiKeys());
  app.post('/api-keys', { preHandler: ownerOrClient }, async (req) => {
    const p = req.principal as Extract<Principal, { kind: 'user' }>;
    return createApiKey(String(body(req).name ?? 'API key'), p.userId);
  });
  app.delete('/api-keys/:id', { preHandler: ownerOrClient }, async (req) => {
    await revokeApiKey(id(req));
    return { ok: true };
  });

  // ---------------- Accounts ----------------
  app.get('/accounts', async () => accounts.listAccounts());
  app.get('/accounts/:id', async (req) => accounts.publicAccount(await accounts.getAccount(id(req))));
  app.patch('/accounts/:id', async (req) => accounts.updateAccount(id(req), { automation_enabled: body(req).automation_enabled, brand_notes: body(req).brand_notes }));
  app.delete('/accounts/:id', { preHandler: ownerOrClient }, async (req) => {
    await accounts.deleteAccount(id(req));
    return { ok: true };
  });
  app.post('/accounts/:id/sync', async (req) => accounts.syncAccount(id(req)));
  app.post('/accounts/:id/refresh-token', async (req) => {
    await accounts.refreshToken(id(req));
    return accounts.publicAccount(await accounts.getAccount(id(req)));
  });
  app.post('/accounts/:id/subscribe-webhooks', async (req) => {
    await accounts.subscribeWebhooks(await accounts.getAccount(id(req)));
    return accounts.publicAccount(await accounts.getAccount(id(req)));
  });
  app.post('/accounts/:id/sync-ice-breakers', async (req) => {
    await accounts.getAccount(id(req));
    await automations.syncIceBreakers(id(req));
    return { ok: true };
  });
  app.get('/accounts/:id/media', async (req) => media.listIgMedia(id(req), Number(q(req).limit ?? 25), q(req).after));
  app.get('/accounts/:id/media/:mediaId/comments', async (req) =>
    media.listIgComments(id(req), String((req.params as any).mediaId), Number(q(req).limit ?? 50), q(req).after));
  app.get('/accounts/:id/media/:mediaId/insights', async (req) => postInsights.mediaInsights(id(req), String((req.params as any).mediaId), { timeline: q(req).timeline !== 'false' }));
  app.get('/accounts/:id/media/:mediaId/timeline', async (req) => {
    const a = await accounts.getAccount(id(req));
    return postInsights.postTimeline(a.id, String((req.params as any).mediaId));
  });
  app.get('/accounts/:id/post-insights', async (req) =>
    postInsights.listPostInsights(id(req), { limit: Number(q(req).limit ?? 12), type: (['all', 'reels', 'feed'].includes(q(req).type ?? '') ? q(req).type : 'all') as any, refresh: q(req).refresh === '1' }));
  app.get('/accounts/:id/post-tracking', async (req) => postInsights.trackingStatus(id(req)));
  app.put('/accounts/:id/post-tracking', async (req) => postInsights.setPostTracking(id(req), !!(body(req) as any).enabled));
  app.get('/accounts/:id/insights', async (req) => insights.accountInsights(id(req), Number(q(req).days ?? 28), { refresh: q(req).refresh === '1' }));
  app.get('/accounts/:id/audience', async (req) => insights.audienceInsights(id(req), q(req).timeframe === 'this_week' ? 'this_week' : 'this_month', { refresh: q(req).refresh === '1' }));
  app.get('/accounts/:id/publishing-limit', async (req) => posts.publishingLimit(id(req)));

  // ---------------- Comments ----------------
  app.get('/comments', async (req) => media.recentComments({ accountId: optUuid(q(req).account_id), limit: Number(q(req).limit ?? 100) }));
  app.post('/comments/:commentId/reply', async (req) => {
    const b = body(req);
    if (!b.message) throw new HttpError(400, 'message required');
    return media.replyComment(String(b.account_id), String((req.params as any).commentId), String(b.message));
  });
  app.post('/comments/:commentId/hide', async (req) => {
    const b = body(req);
    return media.hideComment(String(b.account_id), String((req.params as any).commentId), b.hide !== false);
  });
  app.delete('/comments/:commentId', async (req) => media.deleteComment(String(q(req).account_id), String((req.params as any).commentId)));

  // ---------------- Contacts & inbox ----------------
  app.get('/contacts', async (req) => {
    const x = q(req);
    return contacts.listContacts({
      accountId: optUuid(x.account_id),
      search: x.search,
      tag: x.tag,
      inWindowOnly: x.in_window === 'true',
      limit: Number(x.limit ?? 50),
      offset: Number(x.offset ?? 0),
    });
  });
  app.get('/contacts/:id', async (req) => contacts.contactDetail(id(req)));
  app.patch('/contacts/:id', async (req) => contacts.updateContact(id(req), body(req)));
  app.delete('/contacts/:id', async (req) => {
    await contacts.deleteContact(id(req));
    return { ok: true };
  });
  app.post('/contacts/:id/refresh-profile', async (req) => {
    const c = await contacts.getContact(id(req));
    const a = await accounts.getAccount(c.account_id);
    await contacts.refreshProfile(a, c, true);
    return contacts.contactDetail(c.id);
  });
  app.get('/contacts/:id/messages', async (req) => messaging.listMessages(id(req), Number(q(req).limit ?? 50), q(req).before));
  app.post('/contacts/:id/read', async (req) => {
    await messaging.markRead(id(req));
    return { ok: true };
  });
  app.post('/contacts/:id/messages', async (req) => {
    const c = await contacts.getContact(id(req));
    const a = await accounts.getAccount(c.account_id);
    const b = body(req);
    const parsed = flows.messageDataSchema.safeParse(b.message ?? { text: b.text });
    if (!parsed.success) throw new HttpError(400, 'Invalid message', parsed.error.issues);
    const source = req.principal?.kind === 'api_key' ? 'api' : 'inbox';
    const mids = await messaging.sendMessageData(a, c, parsed.data as messaging.MessageData, { source, humanAgent: !!b.human_agent });
    if (b.pause_automation_minutes) await contacts.updateContact(c.id, { pause_automation_minutes: Number(b.pause_automation_minutes) });
    await messaging.markRead(c.id);
    return { message_ids: mids };
  });
  app.post('/contacts/:id/start-flow', async (req) => {
    const c = await contacts.getContact(id(req));
    const a = await accounts.getAccount(c.account_id);
    if (!contacts.inWindow(c)) throw new messaging.OutsideWindowError();
    const runId = await flows.startFlow(String(body(req).flow_id), a, c, { trigger: 'manual' });
    return { run_id: runId };
  });
  app.get('/conversations', async (req) => {
    const x = q(req);
    return messaging.listConversations({ accountId: optUuid(x.account_id), unreadOnly: x.unread === 'true', search: x.search, limit: Number(x.limit ?? 50), offset: Number(x.offset ?? 0) });
  });

  // ---------------- Tags & custom fields ----------------
  app.get('/tags', async () => sql`
    SELECT t.*, (SELECT count(*)::int FROM contact_tags ct WHERE ct.tag_id = t.id) AS contacts FROM tags t WHERE ${inWs('t.workspace_id')} ORDER BY t.name`);
  app.post('/tags', async (req) => {
    const b = body(req);
    const tid = await contacts.ensureTag(String(b.name ?? ''), requireWs());
    if (b.color && /^#[0-9a-f]{6}$/i.test(b.color)) await sql`UPDATE tags SET color = ${b.color} WHERE id = ${tid}`;
    const [t] = await sql`SELECT * FROM tags WHERE id = ${tid}`;
    return t;
  });
  app.patch('/tags/:id', async (req) => {
    const b = body(req);
    if (b.color && !/^#[0-9a-f]{6}$/i.test(b.color)) throw new HttpError(400, 'Color must look like #6366f1');
    const name = b.name === undefined ? null : String(b.name).trim().slice(0, 64);
    if (name === '') throw new HttpError(400, 'Tag name required');
    let t: any;
    try {
      [t] = await sql`UPDATE tags SET name = COALESCE(${name}, name), color = COALESCE(${b.color ?? null}, color) WHERE id = ${id(req)} AND ${inWs('workspace_id')} RETURNING *`;
    } catch (err: any) {
      if (err?.code === '23505') throw new HttpError(409, 'A tag with that name already exists');
      throw err;
    }
    if (!t) throw new HttpError(404, 'Tag not found');
    return t;
  });
  app.delete('/tags/:id', async (req) => {
    await sql`DELETE FROM tags WHERE id = ${id(req)} AND ${inWs('workspace_id')}`;
    return { ok: true };
  });
  app.get('/fields', async () => sql`SELECT * FROM custom_fields WHERE ${inWs('workspace_id')} ORDER BY name`);
  app.post('/fields', async (req) => {
    const b = body(req);
    const key = String(b.key ?? '').trim();
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) throw new HttpError(400, 'Key may contain letters, numbers and _ only');
    const type = ['text', 'number', 'email', 'phone', 'date', 'boolean'].includes(b.type) ? b.type : 'text';
    const [f] = await sql`
      INSERT INTO custom_fields (workspace_id, key, name, type) VALUES (${requireWs()}, ${key}, ${String(b.name ?? key).slice(0, 120)}, ${type})
      ON CONFLICT (workspace_id, key) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type RETURNING *`;
    return f;
  });
  app.delete('/fields/:id', async (req) => {
    await sql`DELETE FROM custom_fields WHERE id = ${id(req)} AND ${inWs('workspace_id')}`;
    return { ok: true };
  });

  // ---------------- Flows ----------------
  app.get('/flows', async (req) => flows.listFlows(optUuid(q(req).account_id)));
  app.post('/flows', async (req) => flows.createFlow(body(req)));
  app.get('/flows/runs', async (req) => flows.listRuns({ flowId: optUuid(q(req).flow_id), contactId: optUuid(q(req).contact_id) }));
  app.get('/flows/:id', async (req) => flows.getFlow(id(req)));
  app.put('/flows/:id', async (req) => flows.updateFlow(id(req), body(req)));
  app.patch('/flows/:id', async (req) => flows.updateFlow(id(req), body(req)));
  app.delete('/flows/:id', async (req) => {
    await flows.deleteFlow(id(req));
    return { ok: true };
  });
  app.post('/flows/:id/duplicate', async (req) => flows.duplicateFlow(id(req)));
  app.get('/flows/:id/stats', async (req) => flows.flowStats(id(req)));

  // ---------------- Automations ----------------
  app.get('/automations', async (req) => automations.listAutomations(optUuid(q(req).account_id)));
  app.post('/automations', async (req) => automations.createAutomation(body(req)));
  app.get('/automations/:id', async (req) => automations.getAutomation(id(req)));
  app.patch('/automations/:id', async (req) => automations.updateAutomation(id(req), body(req)));
  app.put('/automations/:id', async (req) => automations.updateAutomation(id(req), body(req)));
  app.delete('/automations/:id', async (req) => {
    await automations.deleteAutomation(id(req));
    return { ok: true };
  });
  app.get('/automations/:id/stats', async (req) => automations.automationStats(id(req)));

  // ---------------- Broadcasts ----------------
  app.get('/broadcasts', async (req) => broadcasts.listBroadcasts(optUuid(q(req).account_id)));
  app.post('/broadcasts/preview', async (req) => {
    const b = body(req);
    const seg = broadcasts.segmentSchema.parse(b.segment ?? {});
    return broadcasts.previewSegment(String(uuid.parse(b.account_id)), seg);
  });
  app.post('/broadcasts', async (req) => broadcasts.createBroadcast(body(req), q(req).send_now === 'true' || body(req).send_now === true));
  app.get('/broadcasts/:id', async (req) => broadcasts.getBroadcast(id(req)));
  app.post('/broadcasts/:id/send', async (req) => broadcasts.sendBroadcast(id(req)));
  app.post('/broadcasts/:id/cancel', async (req) => broadcasts.cancelBroadcast(id(req)));
  app.delete('/broadcasts/:id', async (req) => {
    await broadcasts.deleteBroadcast(id(req));
    return { ok: true };
  });

  // ---------------- Scheduled posts ----------------
  app.get('/posts', async (req) => posts.listPosts(optUuid(q(req).account_id)));
  app.post('/posts', async (req) => posts.createPost(body(req)));
  app.post('/posts/:id/cancel', async (req) => posts.cancelPost(id(req)));
  app.put('/posts/:id/first-comment', async (req) => posts.setFirstComment(id(req), (body(req) as any)?.text ?? null));
  app.post('/posts/:id/retry', async (req) => {
    const pid = id(req);
    const r = await sql`UPDATE scheduled_posts SET status = 'scheduled', error = NULL, scheduled_at = now(), updated_at = now()
      WHERE id = ${pid} AND status = 'failed' AND ${accountInWs('account_id')} RETURNING id`;
    if (!r.length) throw new HttpError(409, 'Only failed posts can be retried');
    await enqueue('post.publish', { postId: pid }, { maxAttempts: 3, dedupeKey: `post:${pid}` });
    return { ok: true };
  });
  app.delete('/posts/:id', async (req) => {
    await posts.deletePost(id(req));
    return { ok: true };
  });

  // ---------------- Uploads ----------------
  app.get('/uploads', async () => media.listUploads());
  // Posting media: import from Google Drive / Dropbox / URL, one-time upload links, status
  app.post('/media/import', async (req) => {
    const b = body(req);
    const r = await postMedia.startImport(String(b.url ?? ''), { filename: b.filename, keep: !!b.keep });
    return postMedia.present(await postMedia.waitForMedia(r.id, Math.min(Number(b.wait_seconds ?? 30), 120)));
  });
  app.post('/media/upload-link', async (req) => postMedia.createUploadLink(body(req)));
  app.get('/media/:id', async (req) => postMedia.getMedia(id(req)));
  app.post('/uploads', async (req) => {
    const file = await (req as any).file();
    if (!file) throw new HttpError(400, 'No file');
    const buf = await file.toBuffer();
    return media.saveUpload(file.filename, file.mimetype, buf);
  });
  app.delete('/uploads/:id', async (req) => {
    await media.deleteUpload(id(req));
    return { ok: true };
  });

  // ---------------- Analytics ----------------
  app.get('/analytics/overview', async (req) => insights.overview({ accountId: optUuid(q(req).account_id), days: Number(q(req).days ?? 30) }));
  app.get('/events', async (req) => {
    const x = q(req);
    return sql`
      SELECT e.*, c.username FROM events e LEFT JOIN contacts c ON c.id = e.contact_id
      WHERE (${x.type ?? null}::text IS NULL OR e.type = ${x.type ?? null})
        AND (${optUuid(x.account_id) ?? null}::uuid IS NULL OR e.account_id = ${optUuid(x.account_id) ?? null}::uuid)
        AND ${accountInWs('e.account_id')}
      ORDER BY e.created_at DESC LIMIT ${Math.min(Number(x.limit ?? 100), 500)}`;
  });

  // ---------------- Outgoing webhooks ----------------
  app.get('/webhooks', async () => sql`SELECT * FROM outgoing_webhooks WHERE ${inWs('workspace_id')} ORDER BY created_at DESC`);
  app.post('/webhooks', async (req) => {
    const b = body(req);
    await assertPublicUrl(String(b.url ?? ''));
    const events = Array.isArray(b.events) && b.events.length ? b.events.map(String) : ['*'];
    const [w] = await sql`
      INSERT INTO outgoing_webhooks (workspace_id, name, url, secret, events) VALUES (${requireWs()}, ${String(b.name ?? 'Webhook').slice(0, 120)}, ${String(b.url)}, ${randomToken(24)}, ${events})
      RETURNING *`;
    return w;
  });
  app.patch('/webhooks/:id', async (req) => {
    const b = body(req);
    if (b.url) await assertPublicUrl(String(b.url));
    const [w] = await sql`
      UPDATE outgoing_webhooks SET name = COALESCE(${b.name ?? null}, name), url = COALESCE(${b.url ?? null}, url),
        events = COALESCE(${Array.isArray(b.events) ? b.events.map(String) : null}::text[], events),
        active = COALESCE(${typeof b.active === 'boolean' ? b.active : null}::boolean, active)
      WHERE id = ${id(req)} AND ${inWs('workspace_id')} RETURNING *`;
    if (!w) throw new HttpError(404, 'Webhook not found');
    return w;
  });
  app.delete('/webhooks/:id', async (req) => {
    await sql`DELETE FROM outgoing_webhooks WHERE id = ${id(req)} AND ${inWs('workspace_id')}`;
    return { ok: true };
  });
  app.post('/webhooks/:id/test', async (req) => {
    const wid = id(req);
    const [own] = await sql`SELECT 1 FROM outgoing_webhooks WHERE id = ${wid} AND ${inWs('workspace_id')}`;
    if (!own) throw new HttpError(404, 'Webhook not found');
    await enqueue('webhook.deliver', {
      hookId: wid,
      event: { type: 'test', data: { hello: 'world' }, created_at: new Date().toISOString() },
    }, { maxAttempts: 1 });
    return { ok: true };
  });


  // ---------------- Apify settings (only for the competitor tracker) ----------------
  app.get('/settings/apify', async () => {
    const ws = await workspaces.getWorkspace(requireWs());
    return { ...(await apify.publicApifySettings()), allowed_for_workspace: ws.allow_apify };
  });
  app.put('/settings/apify', { preHandler: ownerOnly }, async (req) => {
    const b = body(req);
    const patch: any = {};
    if (b.token !== undefined) {
      const t = b.token === null ? null : String(b.token).trim();
      if (t && !/^[A-Za-z0-9_-]{20,120}$/.test(t)) throw new HttpError(400, 'That does not look like an Apify API token (Settings > API & Integrations in Apify)');
      patch.token = t || null;
    }
    for (const k of ['actorId', 'tiktokActorId', 'maxChargePerRunUsd', 'monthlyBudgetUsd', 'useForDiscovery', 'useForScanFallback']) {
      const snake = k.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase());
      if (b[k] !== undefined) patch[k] = b[k];
      else if (b[snake] !== undefined) patch[k] = b[snake];
    }
    return apify.saveApifySettings(patch);
  });
  app.post('/settings/apify/test', { preHandler: ownerOnly }, async (req) => {
    const t = body(req).token ? String(body(req).token).trim() : undefined;
    return apify.testToken(t);
  });

  // ---------------- Competitor tracker ----------------
  app.get('/competitors/niches', async () => competitors.listNiches());
  app.post('/competitors/niches', async (req) => {
    const b = body(req);
    const usernames = Array.isArray(b.usernames) ? b.usernames.map(String) : typeof b.usernames === 'string' ? b.usernames.split(/[\s,]+/) : [];
    return competitors.createNiche(b, { discover: b.discover !== false, usernames });
  });
  app.get('/competitors/niches/:id', async (req) => competitors.getNicheDetail(id(req)));
  app.patch('/competitors/niches/:id', async (req) => competitors.updateNiche(id(req), body(req)));
  app.delete('/competitors/niches/:id', async (req) => competitors.deleteNiche(id(req)));
  app.post('/competitors/niches/:id/discover', async (req) => competitors.requestDiscovery(id(req), 'manual'));
  app.post('/competitors/niches/:id/scan', async (req) => competitors.requestScan(id(req), 'manual'));
  app.post('/competitors/niches/:id/rescore', async (req) => ({ outliers: await competitors.rescoreNiche(id(req)) }));
  app.get('/competitors/niches/:id/competitors', async (req) => competitors.listCompetitors(id(req)));
  app.post('/competitors/niches/:id/competitors', async (req) => {
    const b = body(req);
    const list = Array.isArray(b.usernames) ? b.usernames.map(String) : String(b.usernames ?? '').split(/[\s,]+/);
    const r = await competitors.addCompetitors(id(req), list, 'manual');
    if (r.added.length && b.scan !== false) await competitors.requestScan(id(req), 'manual');
    return r;
  });
  app.patch('/competitors/:id', async (req) => competitors.updateCompetitor(id(req), body(req)));
  app.delete('/competitors/:id', async (req) => competitors.deleteCompetitor(id(req)));
  app.get('/competitors/posts', async (req) => {
    const x = q(req);
    return competitors.listPosts({
      nicheId: optUuid(x.niche_id),
      competitorId: optUuid(x.competitor_id),
      outliersOnly: x.outliers === 'true' || x.outliers === '1',
      sinceDays: x.since_days ? Number(x.since_days) : undefined,
      minScore: x.min_score ? Number(x.min_score) : undefined,
      limit: Number(x.limit ?? 60),
      sort: x.sort,
    });
  });
  app.get('/competitors/scans', async (req) => competitors.listScans(optUuid(q(req).niche_id), Number(q(req).limit ?? 20)));

  // ---------------- AI providers ----------------
  app.get('/ai/providers', async () => ({ providers: await ai.listProviders(), kinds: ai.PROVIDER_KINDS, default_base_urls: ai.DEFAULT_BASE }));
  app.post('/ai/providers', { preHandler: ownerOrClient }, async (req) => ai.createProvider(body(req)));
  app.patch('/ai/providers/:id', { preHandler: ownerOrClient }, async (req) => ai.updateProvider(id(req), body(req)));
  app.delete('/ai/providers/:id', { preHandler: ownerOrClient }, async (req) => ai.deleteProvider(id(req)));
  app.post('/ai/providers/:id/test', async (req) => ai.testProvider(id(req), body(req).model ? String(body(req).model) : undefined));
  app.get('/ai/providers/:id/models', async (req) => {
    try {
      return { models: await ai.listModels(await ai.getProvider(id(req))) };
    } catch (err: any) {
      if (err instanceof ai.AiError) return { models: [], error: err.message };
      throw err;
    }
  });
  app.get('/ai/usage', async (req) => ai.usageSummary(Number(q(req).days ?? 30)));

  // ---------------- AI DM assistant ----------------
  app.get('/ai/agents', async () => aiAgent.listAgents());
  app.post('/ai/agents', async (req) => aiAgent.createAgent(body(req)));
  app.get('/ai/agents/:id', async (req) => aiAgent.getAgent(id(req)));
  app.patch('/ai/agents/:id', async (req) => aiAgent.updateAgent(id(req), body(req)));
  app.delete('/ai/agents/:id', async (req) => aiAgent.deleteAgent(id(req)));
  app.post('/ai/agents/test', async (req) => {
    const b = body(req);
    return aiAgent.testAgent({ agent_id: optUuid(b.agent_id), overrides: b.overrides ?? {}, messages: Array.isArray(b.messages) ? b.messages : [] });
  });

  // ---------------- Reel scripts from outlier posts ----------------
  app.get('/ideas', async (req) => ideas.listIdeas({ status: q(req).status, accountId: optUuid(q(req).account_id), limit: Number(q(req).limit ?? 100) }));
  app.post('/ideas/generate', async (req) => ideas.generateIdeas(body(req)));
  app.get('/ideas/:id', async (req) => ideas.getIdea(id(req)));
  app.patch('/ideas/:id', async (req) => ideas.updateIdea(id(req), body(req)));
  app.delete('/ideas/:id', async (req) => ideas.deleteIdea(id(req)));
  app.post('/ideas/:id/regenerate', async (req) => {
    const b = body(req);
    return ideas.regenerateIdea(id(req), { notes: b.notes === undefined ? undefined : String(b.notes).slice(0, 2000), provider_id: b.provider_id === undefined ? undefined : optUuid(b.provider_id) ?? null, model: b.model === undefined ? undefined : String(b.model).slice(0, 200) });
  });

  // ---------------- Sales: products, orders, payment setup ----------------
  app.get('/products', async () => sales.listProducts());
  app.post('/products', async (req) => sales.createProduct(body(req)));
  app.get('/products/:id', async (req) => sales.getProduct(id(req)));
  app.patch('/products/:id', async (req) => sales.updateProduct(id(req), body(req)));
  app.delete('/products/:id', async (req) => sales.deleteProduct(id(req)));
  app.post('/products/:id/sales-automation', async (req) => sales.createSalesAutomation(id(req), body(req)));
  app.get('/orders', async (req) => sales.listOrders({ status: q(req).status, productId: optUuid(q(req).product_id), search: q(req).search, limit: Number(q(req).limit ?? 100) }));
  app.get('/orders/summary', async (req) => sales.salesSummary(Number(q(req).days ?? 30)));
  app.post('/orders/:id/mark-paid', async (req) => sales.markPaidManually(id(req)));
  app.post('/orders/:id/deliver', async (req) => sales.redeliver(id(req)));
  app.post('/orders/:id/cancel', async (req) => sales.cancelOrder(id(req)));
  app.get('/settings/payments', { preHandler: ownerOrClient }, async () => sales.paymentSettings());
  app.put('/settings/payments', { preHandler: ownerOrClient }, async (req) => {
    const b = body(req);
    return sales.savePaymentSettings({ stripe_secret: b.stripe_secret, lemonsqueezy_secret: b.lemonsqueezy_secret, whop_secret: b.whop_secret, polar_secret: b.polar_secret, rotate_url: b.rotate_url === true });
  });

  // ---------------- Giveaways ----------------
  app.get('/giveaways', async () => giveaways.listGiveaways());
  app.post('/giveaways', async (req) => giveaways.createGiveaway(body(req)));
  app.get('/giveaways/:id', async (req) => giveaways.getGiveaway(id(req)));
  app.patch('/giveaways/:id', async (req) => giveaways.updateGiveaway(id(req), body(req)));
  app.delete('/giveaways/:id', async (req) => giveaways.deleteGiveaway(id(req)));
  app.post('/giveaways/:id/draw', async (req) => giveaways.requestDraw(id(req)));
  app.get('/giveaways/:id/entries', async (req) => {
    const x = q(req);
    return giveaways.listEntries(id(req), { eligible: x.eligible === undefined ? undefined : x.eligible === 'true', limit: Number(x.limit ?? 200), offset: Number(x.offset ?? 0) });
  });
  app.get('/giveaways/:id/entries.csv', async (req, reply) => {
    const csv = await giveaways.entriesCsv(id(req));
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="giveaway-entries.csv"').send(csv);
  });
  app.post('/giveaways/:id/notify', async (req) => giveaways.notifyWinners(id(req), body(req)));

  // ---------------- A/B tests ----------------
  app.get('/ab-tests', async () => abtests.listTests());
  app.post('/ab-tests', async (req) => abtests.createTest(body(req)));
  app.get('/ab-tests/:id', async (req) => abtests.getTest(id(req)));
  app.patch('/ab-tests/:id', async (req) => abtests.updateTest(id(req), body(req)));
  app.delete('/ab-tests/:id', async (req) => {
    await abtests.deleteTest(id(req));
    return { ok: true };
  });
  app.post('/ab-tests/:id/pause', async (req) => abtests.setStatus(id(req), 'paused'));
  app.post('/ab-tests/:id/resume', async (req) => abtests.setStatus(id(req), 'running'));
  app.post('/ab-tests/:id/end', async (req) => {
    const b = body(req);
    if (b.variant_id !== undefined && b.variant_id !== null && !uuid.safeParse(b.variant_id).success) throw new HttpError(400, 'Invalid version');
    return abtests.endTest(id(req), { variantId: b.variant_id ?? null });
  });

  // ---------------- Logs ----------------
  app.get('/logs/webhook-events', { preHandler: agencyOnly }, async (req) => sql`
    SELECT id, object, status, error, received_at, processed_at, payload FROM webhook_events
    ORDER BY received_at DESC LIMIT ${Math.min(Number(q(req).limit ?? 50), 200)}`);
  app.get('/logs/jobs', { preHandler: agencyOnly }, async (req) => sql`
    SELECT id, type, status, attempts, last_error, run_at, created_at, finished_at FROM jobs
    WHERE (${q(req).status ?? null}::text IS NULL OR status = ${q(req).status ?? null})
    ORDER BY id DESC LIMIT ${Math.min(Number(q(req).limit ?? 50), 200)}`);

  void emit;
}
