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
import * as media from '../services/media.js';
import { OUTGOING_EVENT_TYPES, emit } from '../services/events.js';
import { enqueue } from '../jobs.js';
import * as competitors from '../services/competitors.js';
import * as apify from '../services/apify.js';

export type Principal = { kind: 'user'; userId: string; role: string } | { kind: 'api_key'; keyId: string };

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export async function resolvePrincipal(req: FastifyRequest): Promise<Principal | null> {
  const auth = String(req.headers.authorization ?? '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const key = await verifyApiKey(auth.slice(7).trim());
    return key ? { kind: 'api_key', keyId: key.id } : null;
  }
  const user = await currentUser(req);
  return user ? { kind: 'user', userId: user.id, role: user.role } : null;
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
  });

  const ownerOnly = async (req: FastifyRequest) => {
    if (req.principal?.kind !== 'user' || req.principal.role !== 'owner') throw new HttpError(403, 'Only the owner can do this');
  };

  // ---------------- Settings ----------------
  app.get('/settings', async () => {
    const meta = await getMetaApp();
    return {
      meta_app: meta ? { app_id: meta.appId, has_secret: true, verify_token: meta.verifyToken, login_config_id: meta.loginConfigId } : null,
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
  app.get('/users', async () => {
    const rows = await sql`SELECT * FROM users ORDER BY created_at`;
    return rows.map((u: any) => publicUser(u));
  });
  app.post('/users', { preHandler: ownerOnly }, async (req) => {
    const b = body(req);
    const u = await createUser(String(b.email ?? ''), String(b.password ?? ''), String(b.name ?? ''), b.role === 'owner' ? 'owner' : 'member');
    return publicUser(u);
  });
  app.delete('/users/:id', { preHandler: ownerOnly }, async (req) => {
    const uid = id(req);
    if (req.principal?.kind === 'user' && req.principal.userId === uid) throw new HttpError(400, 'You cannot delete yourself');
    await sql`DELETE FROM users WHERE id = ${uid}`;
    return { ok: true };
  });
  app.get('/me', async (req) => {
    if (req.principal?.kind !== 'user') return { api_key: true };
    const [u] = await sql`SELECT * FROM users WHERE id = ${req.principal.userId}`;
    return publicUser(u as any);
  });

  // ---------------- API keys ----------------
  app.get('/api-keys', { preHandler: ownerOnly }, async () => listApiKeys());
  app.post('/api-keys', { preHandler: ownerOnly }, async (req) => {
    const p = req.principal as Extract<Principal, { kind: 'user' }>;
    return createApiKey(String(body(req).name ?? 'API key'), p.userId);
  });
  app.delete('/api-keys/:id', { preHandler: ownerOnly }, async (req) => {
    await revokeApiKey(id(req));
    return { ok: true };
  });

  // ---------------- Accounts ----------------
  app.get('/accounts', async () => accounts.listAccounts());
  app.get('/accounts/:id', async (req) => accounts.publicAccount(await accounts.getAccount(id(req))));
  app.patch('/accounts/:id', async (req) => accounts.updateAccount(id(req), { automation_enabled: body(req).automation_enabled }));
  app.delete('/accounts/:id', { preHandler: ownerOnly }, async (req) => {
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
    await automations.syncIceBreakers(id(req));
    return { ok: true };
  });
  app.get('/accounts/:id/media', async (req) => media.listIgMedia(id(req), Number(q(req).limit ?? 25), q(req).after));
  app.get('/accounts/:id/media/:mediaId/comments', async (req) =>
    media.listIgComments(id(req), String((req.params as any).mediaId), Number(q(req).limit ?? 50), q(req).after));
  app.get('/accounts/:id/media/:mediaId/insights', async (req) => insights.mediaInsights(id(req), String((req.params as any).mediaId)));
  app.get('/accounts/:id/insights', async (req) => insights.accountInsights(id(req), Number(q(req).days ?? 28)));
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
    SELECT t.*, (SELECT count(*)::int FROM contact_tags ct WHERE ct.tag_id = t.id) AS contacts FROM tags t ORDER BY t.name`);
  app.post('/tags', async (req) => {
    const b = body(req);
    const tid = await contacts.ensureTag(String(b.name ?? ''));
    if (b.color && /^#[0-9a-f]{6}$/i.test(b.color)) await sql`UPDATE tags SET color = ${b.color} WHERE id = ${tid}`;
    const [t] = await sql`SELECT * FROM tags WHERE id = ${tid}`;
    return t;
  });
  app.patch('/tags/:id', async (req) => {
    const b = body(req);
    const [t] = await sql`UPDATE tags SET name = COALESCE(${b.name ?? null}, name), color = COALESCE(${b.color ?? null}, color) WHERE id = ${id(req)} RETURNING *`;
    if (!t) throw new HttpError(404, 'Tag not found');
    return t;
  });
  app.delete('/tags/:id', async (req) => {
    await sql`DELETE FROM tags WHERE id = ${id(req)}`;
    return { ok: true };
  });
  app.get('/fields', async () => sql`SELECT * FROM custom_fields ORDER BY name`);
  app.post('/fields', async (req) => {
    const b = body(req);
    const key = String(b.key ?? '').trim();
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) throw new HttpError(400, 'Key may contain letters, numbers and _ only');
    const type = ['text', 'number', 'email', 'phone', 'date', 'boolean'].includes(b.type) ? b.type : 'text';
    const [f] = await sql`
      INSERT INTO custom_fields (key, name, type) VALUES (${key}, ${String(b.name ?? key)}, ${type})
      ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type RETURNING *`;
    return f;
  });
  app.delete('/fields/:id', async (req) => {
    await sql`DELETE FROM custom_fields WHERE id = ${id(req)}`;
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
  app.post('/posts/:id/retry', async (req) => {
    const pid = id(req);
    const r = await sql`UPDATE scheduled_posts SET status = 'scheduled', error = NULL, scheduled_at = now(), updated_at = now() WHERE id = ${pid} AND status = 'failed' RETURNING id`;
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
      ORDER BY e.created_at DESC LIMIT ${Math.min(Number(x.limit ?? 100), 500)}`;
  });

  // ---------------- Outgoing webhooks ----------------
  app.get('/webhooks', async () => sql`SELECT * FROM outgoing_webhooks ORDER BY created_at DESC`);
  app.post('/webhooks', async (req) => {
    const b = body(req);
    await assertPublicUrl(String(b.url ?? ''));
    const events = Array.isArray(b.events) && b.events.length ? b.events.map(String) : ['*'];
    const [w] = await sql`
      INSERT INTO outgoing_webhooks (name, url, secret, events) VALUES (${String(b.name ?? 'Webhook')}, ${String(b.url)}, ${randomToken(24)}, ${events})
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
      WHERE id = ${id(req)} RETURNING *`;
    if (!w) throw new HttpError(404, 'Webhook not found');
    return w;
  });
  app.delete('/webhooks/:id', async (req) => {
    await sql`DELETE FROM outgoing_webhooks WHERE id = ${id(req)}`;
    return { ok: true };
  });
  app.post('/webhooks/:id/test', async (req) => {
    const wid = id(req);
    await enqueue('webhook.deliver', {
      hookId: wid,
      event: { type: 'test', data: { hello: 'world' }, created_at: new Date().toISOString() },
    }, { maxAttempts: 1 });
    return { ok: true };
  });


  // ---------------- Apify settings (only for the competitor tracker) ----------------
  app.get('/settings/apify', async () => apify.publicApifySettings());
  app.put('/settings/apify', { preHandler: ownerOnly }, async (req) => {
    const b = body(req);
    const patch: any = {};
    if (b.token !== undefined) {
      const t = b.token === null ? null : String(b.token).trim();
      if (t && !/^[A-Za-z0-9_-]{20,120}$/.test(t)) throw new HttpError(400, 'That does not look like an Apify API token (Settings > API & Integrations in Apify)');
      patch.token = t || null;
    }
    for (const k of ['actorId', 'maxChargePerRunUsd', 'monthlyBudgetUsd', 'useForDiscovery', 'useForScanFallback']) {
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

  // ---------------- Logs ----------------
  app.get('/logs/webhook-events', async (req) => sql`
    SELECT id, object, status, error, received_at, processed_at, payload FROM webhook_events
    ORDER BY received_at DESC LIMIT ${Math.min(Number(q(req).limit ?? 50), 200)}`);
  app.get('/logs/jobs', async (req) => sql`
    SELECT id, type, status, attempts, last_error, run_at, created_at, finished_at FROM jobs
    WHERE (${q(req).status ?? null}::text IS NULL OR status = ${q(req).status ?? null})
    ORDER BY id DESC LIMIT ${Math.min(Number(q(req).limit ?? 50), 200)}`);

  void emit;
}
