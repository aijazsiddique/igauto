import type { FastifyInstance, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { sql } from '../db.js';
import { hmacSha256Hex, randomToken, safeEqual } from '../crypto.js';
import { getMetaApp, getPinterestApp, getTikTokApp, getYouTubeApp, urls } from '../settings.js';
import { connectWithCode as connectYouTubeWithCode } from '../services/youtube.js';
import { buildGoogleAuthorizeUrl } from '../youtubeApi.js';
import { buildTikTokAuthorizeUrl, connectTikTokWithCode } from '../services/tiktok.js';
import { parseJsonSafe } from '../tiktokApi.js';
import { enqueue } from '../jobs.js';
import { buildPinterestAuthorizeUrl } from '../pinterestApi.js';
import { connectPinterestWithCode } from '../services/pinterest.js';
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
      DELETE FROM oauth_states WHERE state = ${state} AND provider = 'instagram' AND created_at > now() - interval '30 minutes' RETURNING user_id, workspace_id`;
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

  // ---------------- Pinterest OAuth ----------------
  app.get('/oauth/pinterest/start', async (req, reply) => {
    const user = await currentUser(req);
    if (!user) return reply.redirect('/login');
    const pin = await getPinterestApp();
    if (!pin) return reply.redirect('/pinterest?tab=accounts&error=' + encodeURIComponent('Add your Pinterest app ID and secret key in Settings > Pinterest app first'));
    let workspaceId = user.workspace_id ?? (await mainWorkspaceId());
    const qy = req.query as any;
    const wanted = String(qy?.workspace ?? '');
    if (!user.workspace_id && /^[0-9a-f-]{36}$/i.test(wanted)) {
      const [w] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${wanted}`;
      if (w) workspaceId = w.id;
    }
    const env = qy?.env === 'sandbox' ? 'sandbox' : 'production';
    const state = randomToken(24);
    await sql`INSERT INTO oauth_states (state, user_id, workspace_id, provider, env) VALUES (${state}, ${user.id}, ${workspaceId}, 'pinterest', ${env})`;
    return reply.redirect(buildPinterestAuthorizeUrl(pin.appId, urls().pinterestRedirectUrl, state));
  });

  app.get('/oauth/pinterest/callback', async (req, reply) => {
    const qy = req.query as any;
    const back = (params: Record<string, string>) => reply.redirect('/pinterest?' + new URLSearchParams({ tab: 'accounts', ...params }).toString());
    if (qy.error) {
      const reason = String(qy.error_description ?? qy.error);
      return back({ error: /denied|cancel/i.test(String(qy.error)) ? 'The Pinterest login was cancelled.' : `Pinterest refused the login: ${reason}` });
    }
    const state = String(qy.state ?? '');
    const rows = await sql<{ user_id: string; workspace_id: string; env: string | null }[]>`
      DELETE FROM oauth_states WHERE state = ${state} AND provider = 'pinterest' AND created_at > now() - interval '30 minutes'
      RETURNING user_id, workspace_id, env`;
    if (!rows.length) return back({ error: 'Login link expired or invalid. Please try connecting again.' });
    try {
      const env = rows[0]!.env === 'sandbox' ? 'sandbox' : 'production';
      const acc = await connectPinterestWithCode(String(qy.code ?? ''), rows[0]!.workspace_id, env);
      return back({ connected: acc.username, env, workspace: rows[0]!.workspace_id });
    } catch (err: any) {
      logger.error({ err: err.message }, 'pinterest oauth callback failed');
      return back({ error: `Could not connect: ${err.message}` });
    }
  });

  // ---------------- TikTok OAuth (TikTok API for Business, account holder authorization) ----------------
  app.get('/oauth/tiktok/start', async (req, reply) => {
    const user = await currentUser(req);
    if (!user) return reply.redirect('/login');
    const tt = await getTikTokApp();
    if (!tt?.authUrl) return reply.redirect('/tiktok?tab=accounts&error=' + encodeURIComponent('Add your TikTok app ID, secret and authorization URL in Settings > TikTok app first'));
    let workspaceId = user.workspace_id ?? (await mainWorkspaceId());
    const wanted = String((req.query as any)?.workspace ?? '');
    if (!user.workspace_id && /^[0-9a-f-]{36}$/i.test(wanted)) {
      const [w] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${wanted}`;
      if (w) workspaceId = w.id;
    }
    const state = randomToken(24);
    await sql`INSERT INTO oauth_states (state, user_id, workspace_id, provider) VALUES (${state}, ${user.id}, ${workspaceId}, 'tiktok')`;
    return reply.redirect(buildTikTokAuthorizeUrl(tt.authUrl, state));
  });

  const tiktokCallback = async (req: FastifyRequest, reply: any) => {
    const qy = req.query as any;
    const back = (params: Record<string, string>) => reply.redirect('/tiktok?' + new URLSearchParams({ tab: 'accounts', ...params }).toString());
    if (qy.error) {
      const reason = String(qy.error_description ?? qy.error);
      return back({ error: /denied|cancel/i.test(String(qy.error)) ? 'The TikTok login was cancelled.' : `TikTok refused the login: ${reason}` });
    }
    const state = String(qy.state ?? '');
    const rows = await sql<{ user_id: string; workspace_id: string }[]>`
      DELETE FROM oauth_states WHERE state = ${state} AND provider = 'tiktok' AND created_at > now() - interval '30 minutes'
      RETURNING user_id, workspace_id`;
    if (!rows.length) return back({ error: 'Login link expired or invalid. Please try connecting again.' });
    const code = String(qy.auth_code ?? qy.code ?? '');
    if (!code) return back({ error: 'TikTok did not send a login code back.' });
    try {
      const acc = await connectTikTokWithCode(code, rows[0]!.workspace_id);
      return back({ connected: acc.username || acc.display_name || 'TikTok account', workspace: rows[0]!.workspace_id });
    } catch (err: any) {
      logger.error({ err: err.message }, 'tiktok oauth callback failed');
      return back({ error: `Could not connect: ${err.message}` });
    }
  };
  app.get('/oauth/tiktok/callback/', tiktokCallback);
  app.get('/oauth/tiktok/callback', tiktokCallback);

  // ---------------- YouTube OAuth (Google OAuth 2.0, Web application client) ----------------
  app.get('/oauth/youtube/start', async (req, reply) => {
    const user = await currentUser(req);
    if (!user) return reply.redirect('/login');
    const yt = await getYouTubeApp();
    if (!yt) return reply.redirect('/youtube?tab=channels&error=' + encodeURIComponent('Add your Google OAuth client ID and secret in Settings > YouTube app first'));
    let workspaceId = user.workspace_id ?? (await mainWorkspaceId());
    const wanted = String((req.query as any)?.workspace ?? '');
    if (!user.workspace_id && /^[0-9a-f-]{36}$/i.test(wanted)) {
      const [w] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE id = ${wanted}`;
      if (w) workspaceId = w.id;
    }
    const state = randomToken(24);
    await sql`INSERT INTO oauth_states (state, user_id, workspace_id, provider) VALUES (${state}, ${user.id}, ${workspaceId}, 'youtube')`;
    return reply.redirect(buildGoogleAuthorizeUrl(yt.clientId, urls().youtubeRedirectUrl, state));
  });

  app.get('/oauth/youtube/callback', async (req, reply) => {
    const qy = req.query as any;
    const back = (params: Record<string, string>) => reply.redirect('/youtube?' + new URLSearchParams({ tab: 'channels', ...params }).toString());
    if (qy.error) {
      const reason = String(qy.error_description ?? qy.error);
      return back({ error: /denied|cancel/i.test(String(qy.error)) ? 'The Google login was cancelled.' : `Google refused the login: ${reason}` });
    }
    const state = String(qy.state ?? '');
    const rows = await sql<{ user_id: string; workspace_id: string }[]>`
      DELETE FROM oauth_states WHERE state = ${state} AND provider = 'youtube' AND created_at > now() - interval '30 minutes'
      RETURNING user_id, workspace_id`;
    if (!rows.length) return back({ error: 'Login link expired or invalid. Please try connecting again.' });
    const code = String(qy.code ?? '');
    if (!code) return back({ error: 'Google did not send a login code back.' });
    try {
      const ch = await connectYouTubeWithCode(code, rows[0]!.workspace_id);
      return back({ connected: ch.title || 'YouTube channel', workspace: rows[0]!.workspace_id });
    } catch (err: any) {
      logger.error({ err: err.message }, 'youtube oauth callback failed');
      return back({ error: `Could not connect: ${err.message}` });
    }
  });

  // ---------------- TikTok webhooks (post publishing + comments) ----------------
  app.post('/webhooks/tiktok', { config: { rateLimit: false } }, async (req, reply) => {
    const tt = await getTikTokApp();
    if (!tt) return reply.code(503).send({ error: 'not configured' });
    const raw: Buffer | undefined = (req as any).rawBody;
    const header = String(req.headers['tiktok-signature'] ?? '');
    const parts = Object.fromEntries(header.split(',').map((kv) => kv.trim().split('=') as [string, string]).filter((kv) => kv.length === 2));
    const t = Number(parts.t);
    const expected = raw ? hmacSha256Hex(tt.secret, Buffer.concat([Buffer.from(`${parts.t}.`), raw])) : '';
    // TikTok retries for up to 72 hours, so only very old timestamps are refused
    if (!raw || !parts.s || !safeEqual(parts.s, expected) || !Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 80 * 3600) {
      logger.warn('tiktok webhook signature mismatch');
      return reply.code(401).send({ error: 'bad signature' });
    }
    let body: any;
    try {
      body = parseJsonSafe(raw.toString('utf8'));
    } catch {
      return reply.code(400).send({ error: 'bad json' });
    }
    const event = String(body?.event ?? '');
    let content: any = body?.content;
    if (typeof content === 'string') {
      try {
        content = parseJsonSafe(content);
      } catch {
        content = {};
      }
    }
    if (event) await enqueue('tiktok.webhook', { event, user_openid: String(body.user_openid ?? ''), content: content ?? {} }, { maxAttempts: 3 });
    return reply.send({ ok: true });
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

  const page = (title: string, bodyHtml: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6;color:#222}h2{margin-top:1.6em}</style></head>
<body>${bodyHtml}</body></html>`;

  app.get('/privacy', async (_req, reply) => {
    const host = new URL(config.publicUrl).host;
    reply.type('text/html').send(page(`Privacy policy – ${host}`, `<h1>Privacy policy</h1>
<p><strong>${host}</strong> ("igauto") is a private tool its owner uses to manage their own Instagram professional accounts, Pinterest accounts, TikTok accounts and YouTube channels through the official Instagram API (Meta), the official Pinterest API, TikTok API for Business and the YouTube API Services. It is not offered to the public.</p>
<h2>Instagram</h2>
<p>When you message, comment on or mention a connected Instagram account, we receive your Instagram-scoped ID, username, name, profile picture and the content of the interaction from Meta, so the account owner can reply to you and run automated replies you asked for (for example by commenting a keyword).</p>
<h2>Pinterest</h2>
<p>When the account owner connects a Pinterest account, igauto receives an access token from Pinterest with the permissions they approve (reading the account profile, boards and Pins, creating boards and Pins, and reading analytics). igauto uses it only to publish the Pins the owner schedules, list their boards, show Pinterest Trends keyword data and show analytics for their own account. igauto does not collect information about other Pinterest users. Tokens are stored encrypted and can be removed at any time by disconnecting the account in igauto or removing the app in Pinterest's settings (Security and logins &gt; Apps).</p>
<h2>TikTok</h2>
<p>When the account owner connects a TikTok account, igauto receives access tokens from TikTok with the permissions they approve (reading the account profile and statistics, reading their own posts and post insights, publishing posts, and reading and replying to comments on their own posts). igauto uses them only to publish the posts the owner schedules, show insights for their own account and posts, and let the owner read, reply to and moderate comments on their own posts, including automatic public replies the owner sets up. When you comment on a connected account's TikTok post, igauto receives your comment, your TikTok username and display name from TikTok for that purpose. igauto does not download or re-publish TikTok videos and does not collect data about other TikTok accounts through TikTok's API. Tokens are stored encrypted and can be removed at any time by disconnecting the account in igauto or removing the app in TikTok's settings (Settings and privacy &gt; Security &gt; Manage app permissions).</p>
<h2>YouTube</h2>
<p>igauto uses the YouTube API Services. When the account owner connects a YouTube channel with their Google account, igauto receives tokens from Google with the permissions they approve (managing their YouTube channel and reading its YouTube Analytics). igauto uses them only to upload and schedule the videos the owner chooses, set thumbnails and playlists, show analytics for their own channel and videos, and let the owner read, reply to and moderate comments on their own videos, including automatic replies the owner sets up. When you comment on a connected channel's video, igauto receives your comment, your YouTube channel name and picture from YouTube for that purpose. For competitor research the owner can look at other channels' public information (channel name, subscriber count and public videos with their view, like and comment counts) through the YouTube Data API. By using these features you also agree to the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>; Google's use of data is described in the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>. Tokens are stored encrypted. The owner can disconnect a channel in igauto at any time, or remove igauto's access in their Google account at <a href="https://security.google.com/settings/security/permissions">security.google.com/settings/security/permissions</a>; disconnecting deletes the stored tokens and the channel's stored data, and stored YouTube data is refreshed regularly and not kept longer than needed.</p>
<h2>How data is used</h2>
<p>Data is used only to provide these features to the account owner. It is not sold, used for advertising, or shared with third parties, except services the account owner configures to process content on their behalf (for example an AI provider that writes draft captions).</p>
<h2>Retention and deletion</h2>
<p>Data is kept while the account owner uses this tool. Disconnecting an account deletes its stored tokens, boards, scheduled posts and Pins, comments and statistics. To ask for your data to be deleted, send a direct message saying "delete my data" to the Instagram account you interacted with, or contact the owner of this site.</p>
<p>Last updated: 2 January 2027.</p>`));
  });

  app.get('/terms', async (_req, reply) => {
    const host = new URL(config.publicUrl).host;
    reply.type('text/html').send(page(`Terms of use – ${host}`, `<h1>Terms of use</h1>
<p><strong>${host}</strong> is a private tool for its owner and the people they invite. By using it you agree to use it only with accounts you own or manage, and to follow Instagram's, Pinterest's, TikTok's and YouTube's own terms (including the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>), developer policies and community guidelines.</p>
<p>The tool is provided as is, without warranty. Content you publish through it is your responsibility.</p>
<p>See also the <a href="/privacy">privacy policy</a>.</p>`));
  });
}
