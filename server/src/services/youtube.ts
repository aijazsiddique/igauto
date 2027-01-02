import { z } from 'zod';
import { sql } from '../db.js';
import { decrypt, encrypt } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { inWs } from '../context.js';
import { enqueue, registerJob } from '../jobs.js';
import { getSetting, getYouTubeApp, setSetting, urls } from '../settings.js';
import { logger } from '../logger.js';
import { emit } from './events.js';
import {
  GoogleTokenResponse,
  SCOPES,
  YouTubeClient,
  YouTubeError,
  bestThumb,
  exchangeGoogleCode,
  explainYouTubeError,
  quotaDay,
  quotaUsedToday,
  refreshGoogleToken,
  revokeGoogleToken,
} from '../youtubeApi.js';

/**
 * YouTube channels connected with Google OAuth (Web application client in the owner's Google Cloud project).
 * Access tokens last one hour; the refresh token lasts until revoked (except in "Testing" apps, where Google ends it after 7 days).
 */

export interface YouTubeChannelRow {
  id: string;
  workspace_id: string;
  channel_id: string;
  title: string;
  handle: string | null;
  description: string | null;
  thumbnail_url: string | null;
  country: string | null;
  published_at: Date | null;
  uploads_playlist_id: string | null;
  subscriber_count: string | null;
  hidden_subscriber_count: boolean | null;
  view_count: string | null;
  video_count: number | null;
  made_for_kids: boolean | null;
  audience: any;
  brand_notes: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  token_expires_at: Date | null;
  scopes: string[];
  status: string;
  status_message: string | null;
  post_tracking: boolean;
  automation_enabled: boolean;
  videos_synced_at: Date | null;
  insights_synced_at: Date | null;
  comments_checked_at: Date | null;
  held_checked_at: Date | null;
  last_synced_at: Date | null;
  created_at: Date;
}

export function publicChannel(c: YouTubeChannelRow) {
  const { access_token_enc: _a, refresh_token_enc: _r, ...rest } = c;
  const missing = SCOPES.filter((s) => c.scopes.length && !c.scopes.includes(s));
  return {
    ...rest,
    missing_scopes: missing,
    channel_url: c.handle ? `https://www.youtube.com/@${c.handle}` : `https://www.youtube.com/channel/${c.channel_id}`,
    studio_url: `https://studio.youtube.com/channel/${c.channel_id}`,
  };
}

export async function listChannels() {
  const rows = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE ${inWs('workspace_id')} ORDER BY created_at`;
  return rows.map(publicChannel);
}

export async function getChannel(id: string): Promise<YouTubeChannelRow> {
  const [r] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'YouTube channel not found');
  return r;
}

/** By uuid, channel id (UC...), @handle or title. With no ref: the workspace's first active channel. */
export async function resolveChannel(ref?: string | null): Promise<YouTubeChannelRow> {
  if (!ref) {
    const [r] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE ${inWs('workspace_id')} ORDER BY (status = 'active') DESC, created_at LIMIT 1`;
    if (!r) throw new HttpError(400, 'Connect a YouTube channel first (YouTube page > Channels)');
    return r;
  }
  const s = ref.trim().replace(/^@/, '');
  const [r] = await sql<YouTubeChannelRow[]>`
    SELECT * FROM youtube_channels
    WHERE (id::text = ${s} OR channel_id = ${s} OR lower(handle) = lower(${s}) OR lower(title) = lower(${s})) AND ${inWs('workspace_id')} LIMIT 1`;
  if (!r) throw new HttpError(404, `YouTube channel "${ref}" not found`);
  return r;
}

// ---------------------------------------------------------------- tokens

const scopeList = (s?: string) => String(s ?? '').split(/\s+/).filter(Boolean);

async function requireApp() {
  const app = await getYouTubeApp();
  if (!app) throw new HttpError(400, 'Add your Google OAuth client ID and secret in Settings > YouTube app first');
  return app;
}

export async function refreshChannelToken(id: string): Promise<YouTubeChannelRow> {
  const [c] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${id}`;
  if (!c) throw new HttpError(404, 'YouTube channel not found');
  if (!c.refresh_token_enc) throw new HttpError(400, 'This YouTube login can not be refreshed. Reconnect the channel.');
  const app = await requireApp();
  try {
    const tok = await refreshGoogleToken(app.clientId, app.clientSecret, decrypt(c.refresh_token_enc));
    const expires = new Date(Date.now() + Number(tok.expires_in ?? 3600) * 1000);
    const [row] = await sql<YouTubeChannelRow[]>`
      UPDATE youtube_channels SET access_token_enc = ${encrypt(tok.access_token)},
        refresh_token_enc = ${tok.refresh_token ? encrypt(tok.refresh_token) : c.refresh_token_enc},
        token_expires_at = ${expires}, scopes = ${tok.scope ? scopeList(tok.scope) : c.scopes},
        status = 'active', status_message = NULL, updated_at = now()
      WHERE id = ${c.id} RETURNING *`;
    return row!;
  } catch (err) {
    if (err instanceof YouTubeError && err.status !== 0 && !err.isTransient) await markTokenError(c, explainYouTubeError(err));
    throw err;
  }
}

async function markTokenError(c: YouTubeChannelRow, message: string) {
  await sql`UPDATE youtube_channels SET status = 'token_expired', status_message = ${message.slice(0, 500)}, updated_at = now() WHERE id = ${c.id}`;
  await emit({ type: 'youtube.token_error', workspaceId: c.workspace_id, data: { youtube_channel_id: c.id, channel: c.title, message } });
}

/** Run an API call for a channel with a fresh token; a refused login marks the channel so the user sees it. */
export async function withYouTube<T>(c: YouTubeChannelRow, fn: (cl: YouTubeClient) => Promise<T>): Promise<T> {
  let ch = c;
  const stale = (x: YouTubeChannelRow) => !!x.refresh_token_enc && (!x.token_expires_at || new Date(x.token_expires_at).getTime() < Date.now() + 3 * 60_000);
  if (stale(ch)) {
    const [fresh] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${ch.id}`;
    ch = fresh ?? ch;
    if (stale(ch)) ch = await refreshChannelToken(ch.id);
  }
  try {
    return await fn(new YouTubeClient({ token: decrypt(ch.access_token_enc) }));
  } catch (err) {
    if (err instanceof YouTubeError && err.status === 401 && ch.refresh_token_enc) {
      // one refresh + retry: the token may have ended early
      ch = await refreshChannelToken(ch.id);
      try {
        return await fn(new YouTubeClient({ token: decrypt(ch.access_token_enc) }));
      } catch (err2) {
        if (err2 instanceof YouTubeError && err2.status === 401) await markTokenError(ch, explainYouTubeError(err2));
        throw err2;
      }
    }
    if (err instanceof YouTubeError && err.status === 401) await markTokenError(ch, explainYouTubeError(err));
    throw err;
  }
}

/** Same as withYouTube, with YouTube errors turned into readable HTTP errors for the API and MCP */
export async function callYouTube<T>(c: YouTubeChannelRow, fn: (cl: YouTubeClient) => Promise<T>): Promise<T> {
  try {
    return await withYouTube(c, fn);
  } catch (err) {
    if (err instanceof YouTubeError) throw new HttpError(err.isQuota ? 429 : err.status === 404 ? 404 : 400, explainYouTubeError(err));
    throw err;
  }
}

/**
 * A client for public data (competitor channels): the API key when one is saved, otherwise a connected channel's login.
 * Either way the calls count against the same Google Cloud project quota.
 */
export async function publicReader(workspaceId: string): Promise<{ run: <T>(fn: (c: YouTubeClient) => Promise<T>) => Promise<T>; via: string } | null> {
  const app = await getYouTubeApp();
  if (app?.apiKey) return { via: 'api_key', run: (fn) => fn(new YouTubeClient({ apiKey: app.apiKey! })) };
  const [c] = await sql<YouTubeChannelRow[]>`
    SELECT * FROM youtube_channels WHERE status = 'active' ORDER BY (workspace_id = ${workspaceId}) DESC, created_at LIMIT 1`;
  if (!c) return null;
  return { via: `channel:${c.title}`, run: (fn) => withYouTube(c, fn) };
}

registerJob('youtube.refresh_tokens', async () => {
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM youtube_channels
      WHERE refresh_token_enc IS NOT NULL AND status <> 'token_expired' AND (token_expires_at IS NULL OR token_expires_at < now() + interval '10 minutes')`;
    for (const r of rows) {
      try {
        await refreshChannelToken(r.id);
      } catch (err: any) {
        logger.warn({ youtubeChannelId: r.id, err: err.message }, 'youtube token refresh failed');
      }
    }
  } finally {
    await enqueue('youtube.refresh_tokens', {}, { delayMs: 30 * 60_000, dedupeKey: 'youtube.refresh_tokens' });
  }
});

// ---------------------------------------------------------------- connect

export async function connectWithCode(code: string, workspaceId: string): Promise<YouTubeChannelRow> {
  const app = await requireApp();
  let tok: GoogleTokenResponse;
  try {
    tok = await exchangeGoogleCode(app.clientId, app.clientSecret, code, urls().youtubeRedirectUrl);
  } catch (err) {
    throw new HttpError(400, `Google did not accept the login: ${explainYouTubeError(err)}`);
  }
  if (!tok.access_token) throw new HttpError(400, 'Google did not return a token for this login');
  const granted = scopeList(tok.scope);
  if (granted.length && !granted.includes(SCOPES[0]!)) {
    throw new HttpError(400, 'The YouTube permission was not allowed on Google\'s screen. Connect again and tick every box.');
  }
  const client = new YouTubeClient({ token: tok.access_token });
  let ch: any;
  try {
    const r = await client.channels({ mine: true });
    ch = r.items?.[0];
  } catch (err) {
    throw new HttpError(400, explainYouTubeError(err));
  }
  if (!ch?.id) throw new HttpError(400, 'This Google account has no YouTube channel. Create one on youtube.com (or pick the channel on Google\'s screen), then connect again.');
  const expires = new Date(Date.now() + Number(tok.expires_in ?? 3600) * 1000);
  const [row] = await sql<YouTubeChannelRow[]>`
    INSERT INTO youtube_channels (workspace_id, channel_id, title, access_token_enc, refresh_token_enc, token_expires_at, scopes)
    VALUES (${workspaceId}, ${ch.id}, ${ch.snippet?.title ?? ''}, ${encrypt(tok.access_token)}, ${tok.refresh_token ? encrypt(tok.refresh_token) : null},
      ${expires}, ${granted})
    ON CONFLICT (channel_id) DO UPDATE SET
      access_token_enc = EXCLUDED.access_token_enc,
      refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, youtube_channels.refresh_token_enc),
      token_expires_at = EXCLUDED.token_expires_at, scopes = EXCLUDED.scopes, status = 'active', status_message = NULL, updated_at = now()
    WHERE youtube_channels.workspace_id = EXCLUDED.workspace_id
    RETURNING *`;
  if (!row) throw new HttpError(409, 'This YouTube channel is already connected in another workspace. Remove it there first.');
  await saveChannelData(row.id, ch);
  await enqueue('youtube.insights.sync', { channelId: row.id }, { delayMs: 5_000, dedupeKey: `youtube.insights.sync:${row.id}` });
  const [fresh] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${row.id}`;
  return fresh!;
}

const int = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

async function saveChannelData(id: string, ch: any) {
  const s = ch.snippet ?? {};
  const st = ch.statistics ?? {};
  await sql`
    UPDATE youtube_channels SET title = ${s.title ?? ''}, handle = ${s.customUrl ? String(s.customUrl).replace(/^@/, '') : null},
      description = ${s.description ?? null}, thumbnail_url = ${bestThumb(s.thumbnails)}, country = ${s.country ?? null},
      published_at = ${s.publishedAt ?? null}, uploads_playlist_id = ${ch.contentDetails?.relatedPlaylists?.uploads ?? null},
      subscriber_count = ${int(st.subscriberCount)}, hidden_subscriber_count = ${st.hiddenSubscriberCount ?? null},
      view_count = ${int(st.viewCount)}, video_count = ${int(st.videoCount)}, made_for_kids = ${ch.status?.madeForKids ?? null},
      status = 'active', status_message = NULL, last_synced_at = now(), updated_at = now()
    WHERE id = ${id}`;
}

export async function syncChannelProfile(c: YouTubeChannelRow) {
  const r: any = await withYouTube(c, (cl) => cl.channels({ mine: true }));
  const ch = r.items?.find((x: any) => x.id === c.channel_id) ?? r.items?.[0];
  if (!ch) throw new HttpError(400, 'YouTube did not return the channel');
  if (ch.id !== c.channel_id) throw new HttpError(409, 'This login now belongs to a different channel. Reconnect the channel.');
  await saveChannelData(c.id, ch);
}

export async function syncChannel(id: string) {
  const c = await getChannel(id);
  try {
    await syncChannelProfile(c);
  } catch (err) {
    if (err instanceof YouTubeError) throw new HttpError(400, explainYouTubeError(err));
    throw err;
  }
  await enqueue('youtube.insights.sync', { channelId: c.id }, { dedupeKey: `youtube.insights.sync:${c.id}` });
  return publicChannel(await getChannel(id));
}

export async function updateChannel(id: string, raw: unknown) {
  const p = z.object({ brand_notes: z.string().max(3000).optional(), post_tracking: z.boolean().optional(), automation_enabled: z.boolean().optional() }).parse(raw ?? {});
  const c = await getChannel(id);
  await sql`
    UPDATE youtube_channels SET brand_notes = ${p.brand_notes ?? c.brand_notes}, post_tracking = ${p.post_tracking ?? c.post_tracking},
      automation_enabled = ${p.automation_enabled ?? c.automation_enabled}, updated_at = now()
    WHERE id = ${id}`;
  return publicChannel(await getChannel(id));
}

export async function deleteChannel(id: string) {
  const c = await getChannel(id);
  const live = await sql`SELECT count(*)::int AS n FROM youtube_posts WHERE channel_id = ${id} AND status IN ('scheduled', 'uploading')`;
  await revokeGoogleToken(c.refresh_token_enc ? decrypt(c.refresh_token_enc) : decrypt(c.access_token_enc));
  await sql`DELETE FROM youtube_channels WHERE id = ${id}`;
  return {
    ok: true,
    note: (live[0] as any)?.n ? `${(live[0] as any).n} post(s) waiting to upload were removed too.` : undefined,
    waiting_note: 'Videos already uploaded and scheduled on YouTube stay scheduled there; change them in YouTube Studio.',
  };
}

// ---------------------------------------------------------------- helpers for the composer

export async function listPlaylists(id: string) {
  const c = await getChannel(id);
  const out: any[] = [];
  let token: string | undefined;
  for (let i = 0; i < 4; i++) {
    const r: any = await callYouTube(c, (cl) => cl.myPlaylists(token));
    for (const p of r.items ?? []) out.push({ id: p.id, title: p.snippet?.title ?? '', privacy: p.status?.privacyStatus ?? null, videos: p.contentDetails?.itemCount ?? null });
    token = r.nextPageToken;
    if (!token) break;
  }
  return out;
}

/** Video categories that can be used for uploads in a region (cached for a week) */
export async function listCategories(region = 'US') {
  const reg = /^[A-Z]{2}$/.test(region.toUpperCase()) ? region.toUpperCase() : 'US';
  const key = `youtube_categories_${reg}`;
  const cached = await getSetting<{ at: string; items: { id: string; title: string }[] }>(key);
  if (cached && Date.now() - new Date(cached.at).getTime() < 7 * 86400_000) return cached.items;
  const [c] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE status = 'active' AND ${inWs('workspace_id')} ORDER BY created_at LIMIT 1`;
  const app = await getYouTubeApp();
  let r: any;
  if (app?.apiKey) r = await new YouTubeClient({ apiKey: app.apiKey }).categories(reg).catch(() => null);
  if (!r && c) r = await withYouTube(c, (cl) => cl.categories(reg)).catch(() => null);
  if (!r) return DEFAULT_CATEGORIES;
  const items = (r.items ?? []).filter((x: any) => x.snippet?.assignable).map((x: any) => ({ id: String(x.id), title: String(x.snippet.title) }));
  if (items.length) await setSetting(key, { at: new Date().toISOString(), items });
  return items.length ? items : DEFAULT_CATEGORIES;
}

export const DEFAULT_CATEGORIES = [
  { id: '1', title: 'Film & Animation' }, { id: '2', title: 'Autos & Vehicles' }, { id: '10', title: 'Music' }, { id: '15', title: 'Pets & Animals' },
  { id: '17', title: 'Sports' }, { id: '19', title: 'Travel & Events' }, { id: '20', title: 'Gaming' }, { id: '22', title: 'People & Blogs' },
  { id: '23', title: 'Comedy' }, { id: '24', title: 'Entertainment' }, { id: '25', title: 'News & Politics' }, { id: '26', title: 'Howto & Style' },
  { id: '27', title: 'Education' }, { id: '28', title: 'Science & Technology' }, { id: '29', title: 'Nonprofits & Activism' },
];

/** What igauto used of the Google Cloud project's YouTube quota today (Pacific day) */
export async function quotaSummary() {
  const used = await quotaUsedToday();
  const app = await getYouTubeApp();
  return {
    day_pacific: quotaDay(),
    shared_units_used: used.shared,
    shared_units_limit: 10_000,
    background_budget: app?.dailyBudget ?? 8000,
    uploads_used: used.uploads,
    uploads_limit: 100,
    searches_used: used.search,
    searches_limit: 100,
    note: 'Default Google limits. Uploads and searches have their own daily limits; everything else shares 10,000 units (a reply, moderation or thumbnail costs 50, reading costs 1). Resets at midnight Pacific.',
  };
}

/** Background work (auto-replies, first comments, scans) stops before the daily budget is used up */
export async function withinBudget(units: number): Promise<boolean> {
  const used = await quotaUsedToday();
  const app = await getYouTubeApp();
  return used.shared + units <= (app?.dailyBudget ?? 8000);
}
