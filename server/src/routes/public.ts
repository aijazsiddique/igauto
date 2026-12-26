import type { FastifyInstance, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { sql } from '../db.js';
import { hmacSha256Hex, randomToken, safeEqual } from '../crypto.js';
import { getMetaApp, urls } from '../settings.js';
import { buildAuthorizeUrl, buildUnifiedAuthorizeUrl } from '../graph.js';
import { connectWithCode } from '../services/accounts.js';
import { ingestWebhook } from '../services/inbound.js';
import { logger } from '../logger.js';
import {
  authenticate,
  changePassword,
  createSession,
  destroySession,
  publicUser,
  sessionUser,
  setupOwner,
  userCount,
} from '../services/auth.js';
import { HttpError } from '../util/errors.js';
import { mainWorkspaceId } from '../context.js';
import { handlePaymentWebhook } from '../services/sales.js';
import { resolveClick } from '../services/abtests.js';

export const SESSION_COOKIE = 'igauto_session';

export function cookieOpts(expires?: Date) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.publicUrl.startsWith('https://'),
    expires,
  };
}

export async function currentUser(req: FastifyRequest) {
  return sessionUser(req.cookies[SESSION_COOKIE]);
}

function parseSignedRequest(signed: string, secret: string): any | null {
  const [sig, payload] = String(signed ?? '').split('.');
  if (!sig || !payload) return null;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Instagram's own explanation for an error message it shows on its login page */
export function friendlyOauthError(message: string): string {
  const m = message.toLowerCase();
  if (m.includes('invalid platform app')) {
    return 'Instagram did not accept the app ID. If your Meta app\'s Instagram use case shows "API setup with Unified login", fill in the Login configuration ID in Settings > Meta app and use the App ID and App secret from App settings > Basic. Otherwise use the Instagram app ID and secret from "API setup with Instagram business login".';
  }
  if (m.includes('redirect_uri') || m.includes('redirect uri')) {
    return 'Instagram did not accept the redirect URI. Copy the OAuth redirect URI from Settings > Meta app into your Meta app under "Set up Instagram business login", exactly as shown.';
  }
  if (m.includes('scope') || m.includes('permission')) {
    return `Instagram refused the requested permissions (${message}). Check that the Instagram business login use case is added to your Meta app.`;
  }
  return `Instagram refused the login request: ${message}`;
}

export async function publicRoutes(app: FastifyInstance) {
  app.get('/healthz', async () => {
    await sql`SELECT 1`;
    return { ok: true };
  });

  // ---------------- Auth ----------------
  app.get('/api/auth/status', async (req) => {
    const user = await currentUser(req);
    const setupRequired = (await userCount()) === 0;
    return { setup_required: setupRequired, setup_code_required: setupRequired && !!config.setupCode, user: user ? publicUser(user) : null };
  });

  const authLimit = { config: { rateLimit: { max: 10, timeWindow: '5 minutes' } } };

  app.post('/api/auth/setup', authLimit, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    if (config.setupCode && !safeEqual(String(b.setup_code ?? '').trim(), config.setupCode)) {
      throw new HttpError(403, 'Wrong setup code. Find it in the igauto server log.');
    }
    const user = await setupOwner(String(b.email ?? ''), String(b.password ?? ''), String(b.name ?? ''));
    const s = await createSession(user.id, req.ip, req.headers['user-agent']);
    reply.setCookie(SESSION_COOKIE, s.token, cookieOpts(s.expires));
    return { user: publicUser(user) };
  });

  app.post('/api/auth/login', authLimit, async (req, reply) => {
    const b = (req.body ?? {}) as any;
    const user = await authenticate(String(b.email ?? ''), String(b.password ?? ''));
    if (!user) throw new HttpError(401, 'Wrong email or password');
    const s = await createSession(user.id, req.ip, req.headers['user-agent']);
    reply.setCookie(SESSION_COOKIE, s.token, cookieOpts(s.expires));
    return { user: publicUser(user) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    await destroySession(req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post('/api/auth/change-password', authLimit, async (req, reply) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, 'Not logged in');
    const b = (req.body ?? {}) as any;
    await changePassword(user.id, String(b.current_password ?? ''), String(b.new_password ?? ''));
    const s = await createSession(user.id, req.ip, req.headers['user-agent']);
    reply.setCookie(SESSION_COOKIE, s.token, cookieOpts(s.expires));
    return { ok: true };
  });

  // ---------------- Instagram OAuth ----------------
  app.get('/oauth/instagram/start', async (req, reply) => {
    const user = await currentUser(req);
    if (!user) return reply.redirect('/login');
    const meta = await getMetaApp();
    if (!meta) return reply.redirect('/settings?error=' + encodeURIComponent('Add your Meta app ID and secret first'));
    // Accounts connect into the user's workspace (client) or the one picked in the app (agency)
    let workspaceId = user.workspace_id ?? (await mainWorkspaceId());
    const wanted = String((req.query as any)?.workspace ?? '');
    if (!user.workspace_id && /^[0-9a-f-]{36}$/i.test(wanted)) {
      const [w] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${wanted}`;
      if (w) workspaceId = w.id;
    }
    const state = randomToken(24);
    await sql`INSERT INTO oauth_states (state, user_id, workspace_id) VALUES (${state}, ${user.id}, ${workspaceId})`;
    const redirectUri = urls().oauthRedirectUrl;
    return reply.redirect(
      meta.loginConfigId
        ? buildUnifiedAuthorizeUrl(meta.appId, meta.loginConfigId, redirectUri, state)
        : buildAuthorizeUrl(meta.appId, redirectUri, state),
    );
  });

  app.get('/oauth/instagram/callback', async (req, reply) => {
    const q = req.query as any;
    const back = (params: Record<string, string>) => reply.redirect('/accounts?' + new URLSearchParams(params).toString());
    if (q.error) {
      const reason = String(q.error_reason ?? q.error);
      return back({ error: reason === 'user_denied' ? 'The Instagram login was cancelled.' : friendlyOauthError(String(q.error_description ?? q.error_message ?? reason)) });
    }
    const state = String(q.state ?? '');
    const rows = await sql<{ user_id: string; workspace_id: string }[]>`
      DELETE FROM oauth_states WHERE state = ${state} AND created_at > now() - interval '30 minutes' RETURNING user_id, workspace_id`;
    if (!rows.length) return back({ error: 'Login link expired or invalid. Please try connecting again.' });
    try {
      const r = await connectWithCode(String(q.code ?? ''), rows[0]!.workspace_id);
      const params: Record<string, string> = { connected: r.accounts.map((a) => a.username).join(','), workspace: rows[0]!.workspace_id };
      if (r.skipped.length) params.skipped = r.skipped.join(',');
      return back(params);
    } catch (err: any) {
      logger.error({ err: err.message, body: err.body }, 'oauth callback failed');
      return back({ error: `Could not connect: ${err.message}` });
    }
  });

  // ---------------- Meta webhooks ----------------
  app.get('/webhooks/instagram', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const meta = await getMetaApp();
    if (q['hub.mode'] === 'subscribe' && meta && q['hub.verify_token'] && safeEqual(q['hub.verify_token'], meta.verifyToken)) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    return reply.code(403).send('Forbidden');
  });

  app.post('/webhooks/instagram', { config: { rateLimit: false } }, async (req, reply) => {
    const meta = await getMetaApp();
    if (!meta) return reply.code(503).send({ error: 'not configured' });
    const raw: Buffer | undefined = (req as any).rawBody;
    const sigHeader = String(req.headers['x-hub-signature-256'] ?? '');
    const expected = 'sha256=' + hmacSha256Hex(meta.appSecret, raw ?? Buffer.alloc(0));
    if (!raw || !safeEqual(sigHeader, expected)) {
      logger.warn('webhook signature mismatch');
      return reply.code(401).send({ error: 'bad signature' });
    }
    await ingestWebhook(req.body);
    return reply.send('EVENT_RECEIVED');
  });

  // ---------------- A/B test link buttons: count the tap, then forward ----------------
  app.get('/go/:code', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { code } = req.params as { code: string };
    const url = await resolveClick(code, { userAgent: String(req.headers['user-agent'] ?? ''), method: req.method });
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex');
    if (!url) return reply.code(404).type('text/plain').send('This link has expired or does not exist.');
    return reply.redirect(url, 302);
  });

  // ---------------- Payment provider webhooks (Stripe, Lemon Squeezy, Gumroad, generic) ----------------
  app.post('/webhooks/payments/:token/:provider', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { token, provider } = req.params as { token: string; provider: string };
    const raw: Buffer = (req as any).rawBody ?? Buffer.from(typeof req.body === 'string' ? req.body : new URLSearchParams((req.body ?? {}) as any).toString());
    try {
      return await handlePaymentWebhook(token, provider, req.headers as any, raw, req.body);
    } catch (err: any) {
      if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
      logger.error({ err: err.message, provider }, 'payment webhook failed');
      return reply.code(500).send({ error: 'Could not process the payment' });
    }
  });

  // Deauthorize callback (user removed the app)
  app.post('/webhooks/instagram/deauthorize', async (req) => {
    const meta = await getMetaApp();
    const data = meta ? parseSignedRequest((req.body as any)?.signed_request, meta.appSecret) : null;
    if (data?.user_id) {
      await sql`UPDATE ig_accounts SET status = 'disconnected', status_message = 'App removed from Instagram account', updated_at = now()
        WHERE ig_id = ${String(data.user_id)} OR app_scoped_id = ${String(data.user_id)}`;
    }
    return { ok: true };
  });

  // Data deletion request callback
  app.post('/webhooks/instagram/data-deletion', async (req) => {
    const meta = await getMetaApp();
    const data = meta ? parseSignedRequest((req.body as any)?.signed_request, meta.appSecret) : null;
    const code = randomToken(12);
    if (data?.user_id) {
      await sql`DELETE FROM ig_accounts WHERE ig_id = ${String(data.user_id)} OR app_scoped_id = ${String(data.user_id)}`;
    }
    return { url: `${config.publicUrl}/privacy?deletion=${code}`, confirmation_code: code };
  });

  app.get('/privacy', async (_req, reply) => {
    const host = new URL(config.publicUrl).host;
    reply.type('text/html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Privacy policy – ${host}</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;color:#222}</style></head>
<body><h1>Privacy policy</h1>
<p>${host} is a private tool used by its owner to manage their own Instagram professional accounts through Meta's official Instagram API.</p>
<h2>What we process</h2><p>When you message, comment on or mention a connected Instagram account, we receive your Instagram-scoped ID, username, name, profile picture and the content of the interaction from Meta, so the account owner can reply to you and run automated replies you asked for (for example by commenting a keyword).</p>
<h2>How it is used</h2><p>Data is used only to reply to you and to show the account owner their conversations and statistics. It is not sold or shared with third parties, except services the account owner configures to process conversations on their behalf.</p>
<h2>Retention and deletion</h2><p>Data is kept while the account owner uses this tool. To ask for your data to be deleted, send a direct message saying "delete my data" to the Instagram account you interacted with, or remove the app in your Instagram settings.</p>
</body></html>`);
  });
}
