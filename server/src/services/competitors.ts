/**
 * Competitor outlier tracker.
 *
 * A niche holds up to `target_count` competitor pages. Pages are added by hand (free) or found through Apify
 * (Meta's API has no way to search Instagram by niche). On the niche's scan days, every competitor's latest posts
 * are read with Meta's official Business Discovery API (business and creator accounts), with Apify as a fallback
 * for personal accounts. A post is an outlier when its views (Reels/videos) or likes+comments are at least
 * `outlier_threshold` times that account's median (whichever of the two is higher).
 */
import { z } from 'zod';
import { sql } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { HttpError } from '../util/errors.js';
import { GraphError } from '../graph.js';
import { clientFor, type IgAccountRow } from './accounts.js';
import * as apify from './apify.js';
import { inWs, requireWs } from '../context.js';
import { publicReader } from './youtube.js';
import { YouTubeError, bestThumb, explainYouTubeError, parseDuration } from '../youtubeApi.js';

// ---------------------------------------------------------------- types & validation

export const USERNAME_RE = /^[a-z0-9._]{1,30}$/;

export function normalizeUsername(raw: string): string | null {
  let u = String(raw ?? '').trim();
  const m = u.match(/instagram\.com\/([A-Za-z0-9._]+)/i) ?? u.match(/tiktok\.com\/@([A-Za-z0-9._]+)/i);
  if (m) u = m[1]!;
  u = u.replace(/^@/, '').replace(/\/+$/, '').toLowerCase();
  return USERNAME_RE.test(u) && !/^\.|\.$|\.\./.test(u) ? u : null;
}

/**
 * A YouTube channel given as @handle, a youtube.com/@handle or /channel/UC... link, or a channel id (UC + 22 characters).
 * Handles are kept lowercase without the @; channel ids keep their case (the API needs it).
 */
export function normalizeYouTubeRef(raw: string): string | null {
  let u = String(raw ?? '').trim();
  const link = u.match(/youtube\.com\/(?:channel\/(UC[A-Za-z0-9_-]{22})|@([A-Za-z0-9._-]{3,30}))/i);
  if (link) u = link[1] ?? `@${link[2]}`;
  if (/^UC[A-Za-z0-9_-]{22}$/.test(u)) return u;
  u = u.replace(/^@/, '').replace(/\/+$/, '').toLowerCase();
  return /^[a-z0-9._-]{3,30}$/.test(u) ? u : null;
}

export function normalizeRef(raw: string, platform: string): string | null {
  return platform === 'youtube' ? normalizeYouTubeRef(raw) : normalizeUsername(raw);
}

export function profileUrl(platform: string, username: string, channelId?: string | null) {
  if (platform === 'youtube') return /^UC[A-Za-z0-9_-]{22}$/.test(username) ? `https://www.youtube.com/channel/${username}` : channelId && !username ? `https://www.youtube.com/channel/${channelId}` : `https://www.youtube.com/@${username}`;
  if (platform === 'tiktok') return `https://www.tiktok.com/@${username}`;
  return `https://www.instagram.com/${username}/`;
}

function isValidTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const cleanList = (max: number) =>
  z
    .array(z.string())
    .max(max)
    .transform((a) => [...new Set(a.map((s) => s.trim().replace(/^#/, '')).filter(Boolean))].map((s) => s.slice(0, 60)));

export const nicheInput = z.object({
  name: z.string().trim().min(1).max(80),
  keywords: cleanList(10).optional(),
  hashtags: cleanList(10).optional(),
  target_count: z.coerce.number().int().min(1).max(200).optional(),
  min_followers: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  max_followers: z.coerce.number().int().min(0).max(1_000_000_000).nullable().optional(),
  scan_days: z.array(z.coerce.number().int().min(0).max(6)).min(1).max(7).optional(),
  scan_hour: z.coerce.number().int().min(0).max(23).optional(),
  timezone: z.string().refine(isValidTimeZone, 'Unknown time zone').optional(),
  posts_per_scan: z.coerce.number().int().min(5).max(100).optional(),
  outlier_threshold: z.coerce.number().min(1.2).max(100).optional(),
  min_post_age_hours: z.coerce.number().int().min(0).max(720).optional(),
  source_account_id: z.string().uuid().nullable().optional(),
  active: z.boolean().optional(),
  /** instagram (default), tiktok or youtube; fixed once the niche exists */
  platform: z.enum(['instagram', 'tiktok', 'youtube']).optional(),
});
export type NicheInput = z.input<typeof nicheInput>;

export interface NicheRow {
  id: string;
  workspace_id: string;
  name: string;
  keywords: string[];
  hashtags: string[];
  target_count: number;
  min_followers: number;
  max_followers: number | null;
  scan_days: number[];
  scan_hour: number;
  timezone: string;
  posts_per_scan: number;
  outlier_threshold: string | number;
  min_post_age_hours: number;
  source_account_id: string | null;
  active: boolean;
  discovery_status: string;
  discovery_message: string | null;
  last_discovery_at: Date | null;
  scan_status: string;
  scan_message: string | null;
  last_scan_at: Date | null;
  next_scan_at: Date | null;
  platform: 'instagram' | 'tiktok' | 'youtube';
}

interface CompetitorRow {
  id: string;
  niche_id: string;
  username: string;
  followers_count: number | null;
  status: string;
}

// ---------------------------------------------------------------- schedule

function localParts(d: Date, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(d);
  const wd = parts.find((p) => p.type === 'weekday')!.value;
  const hour = Number(parts.find((p) => p.type === 'hour')!.value);
  return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd), hour };
}

/** Next time after `from` that falls on one of `days` (0=Sun) at local `hour`:00 in `tz`. */
export function nextScanTime(days: number[], hour: number, tz: string, from = new Date()): Date | null {
  if (!days.length) return null;
  // walk forward in 15-minute steps (handles DST and offsets like +05:30) to the first local hh:00 that matches
  const start = Math.floor(from.getTime() / 900_000) * 900_000 + 900_000;
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, minute: 'numeric' });
  for (let i = 0; i < 8 * 24 * 4; i++) {
    const t = new Date(start + i * 900_000);
    if (Number(fmt.format(t)) !== 0) continue;
    const p = localParts(t, tz);
    if (days.includes(p.weekday) && p.hour === hour) return t;
  }
  return null;
}

// ---------------------------------------------------------------- niches

export async function listNiches() {
  return sql`
    SELECT n.*, a.username AS source_account_username,
      (SELECT count(*)::int FROM competitors c WHERE c.niche_id = n.id AND c.status <> 'paused') AS competitor_count,
      (SELECT count(*)::int FROM competitor_posts p WHERE p.niche_id = n.id AND p.is_outlier) AS outlier_count,
      (SELECT count(*)::int FROM competitor_posts p WHERE p.niche_id = n.id) AS post_count
    FROM competitor_niches n LEFT JOIN ig_accounts a ON a.id = n.source_account_id
    WHERE ${inWs('n.workspace_id')}
    ORDER BY n.created_at`;
}

export async function getNiche(id: string): Promise<NicheRow> {
  const [n] = await sql<NicheRow[]>`SELECT * FROM competitor_niches WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!n) throw new HttpError(404, 'Niche not found');
  return n;
}

/** Find a niche by id or (case-insensitive) name */
export async function resolveNiche(ref: string): Promise<NicheRow> {
  const r = String(ref ?? '').trim();
  const rows = await sql<NicheRow[]>`
    SELECT * FROM competitor_niches WHERE (id::text = ${r} OR lower(name) = lower(${r})) AND ${inWs('workspace_id')} ORDER BY created_at LIMIT 1`;
  if (!rows[0]) throw new HttpError(404, `Niche "${ref}" not found`);
  return rows[0];
}

async function checkSourceAccount(id: string | null | undefined) {
  if (!id) return;
  const [a] = await sql`SELECT id FROM ig_accounts WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!a) throw new HttpError(400, 'Source account not found');
}

export async function createNiche(input: NicheInput, opts: { discover?: boolean; usernames?: string[]; trigger?: string } = {}) {
  const v = nicheInput.parse(input);
  const platform = v.platform ?? 'instagram';
  if (platform !== 'instagram') v.source_account_id = null; // TikTok pages are read through Apify, YouTube channels through the YouTube Data API
  await checkSourceAccount(v.source_account_id);
  const keywords = v.keywords?.length ? v.keywords : [v.name];
  const days = [...new Set(v.scan_days ?? [1, 4])].sort();
  const hour = v.scan_hour ?? 9;
  const tz = v.timezone ?? 'Asia/Qatar';
  if (v.max_followers != null && v.max_followers < (v.min_followers ?? 1000)) throw new HttpError(400, 'Max followers must be above min followers');
  const [n] = await sql<NicheRow[]>`
    INSERT INTO competitor_niches (workspace_id, name, keywords, hashtags, target_count, min_followers, max_followers, scan_days, scan_hour, timezone,
      posts_per_scan, outlier_threshold, min_post_age_hours, source_account_id, active, next_scan_at, platform)
    VALUES (${requireWs()}, ${v.name}, ${keywords}, ${v.hashtags ?? []}, ${v.target_count ?? 10}, ${v.min_followers ?? 1000}, ${v.max_followers ?? null},
      ${days}, ${hour}, ${tz}, ${v.posts_per_scan ?? 30}, ${v.outlier_threshold ?? 3}, ${v.min_post_age_hours ?? 24},
      ${v.source_account_id ?? null}, ${v.active ?? true}, ${nextScanTime(days, hour, tz)}, ${platform})
    RETURNING *`;
  if (opts.usernames?.length) await addCompetitors(n!.id, opts.usernames, 'manual');
  if (opts.discover !== false) await requestDiscovery(n!.id, opts.trigger ?? 'manual');
  return getNicheDetail(n!.id);
}

export async function updateNiche(id: string, input: Partial<NicheInput>) {
  const cur = await getNiche(id);
  const v = nicheInput.partial().parse(input);
  const label = cur.platform === 'tiktok' ? 'TikTok pages' : cur.platform === 'youtube' ? 'YouTube channels' : 'Instagram pages';
  if (v.platform && v.platform !== cur.platform) throw new HttpError(400, `This niche tracks ${label}. Make a new niche for the other platform.`);
  if (cur.platform !== 'instagram' && v.source_account_id) throw new HttpError(400, `${cur.platform === 'tiktok' ? 'TikTok' : 'YouTube'} niches do not use an Instagram account`);
  await checkSourceAccount(v.source_account_id);
  const days = v.scan_days ? [...new Set(v.scan_days)].sort() : cur.scan_days;
  const hour = v.scan_hour ?? cur.scan_hour;
  const tz = v.timezone ?? cur.timezone;
  const minF = v.min_followers ?? cur.min_followers;
  const maxF = v.max_followers === undefined ? cur.max_followers : v.max_followers;
  if (maxF != null && maxF < minF) throw new HttpError(400, 'Max followers must be above min followers');
  const active = v.active ?? cur.active;
  await sql`
    UPDATE competitor_niches SET
      name = ${v.name ?? cur.name},
      keywords = ${v.keywords ?? cur.keywords},
      hashtags = ${v.hashtags ?? cur.hashtags},
      target_count = ${v.target_count ?? cur.target_count},
      min_followers = ${minF},
      max_followers = ${maxF},
      scan_days = ${days},
      scan_hour = ${hour},
      timezone = ${tz},
      posts_per_scan = ${v.posts_per_scan ?? cur.posts_per_scan},
      outlier_threshold = ${v.outlier_threshold ?? Number(cur.outlier_threshold)},
      min_post_age_hours = ${v.min_post_age_hours ?? cur.min_post_age_hours},
      source_account_id = ${v.source_account_id === undefined ? cur.source_account_id : v.source_account_id},
      active = ${active},
      next_scan_at = ${active ? nextScanTime(days, hour, tz) : null},
      updated_at = now()
    WHERE id = ${id}`;
  // Threshold or age changes re-score saved posts right away
  if (v.outlier_threshold !== undefined || v.min_post_age_hours !== undefined) await rescoreNiche(id);
  return getNicheDetail(id);
}

export async function deleteNiche(id: string) {
  await getNiche(id);
  await sql`DELETE FROM competitor_niches WHERE id = ${id}`;
  return { ok: true };
}

export async function getNicheDetail(id: string) {
  const [n] = await sql`
    SELECT n.*, a.username AS source_account_username,
      (SELECT count(*)::int FROM competitors c WHERE c.niche_id = n.id AND c.status <> 'paused') AS competitor_count,
      (SELECT count(*)::int FROM competitor_posts p WHERE p.niche_id = n.id AND p.is_outlier) AS outlier_count,
      (SELECT count(*)::int FROM competitor_posts p WHERE p.niche_id = n.id) AS post_count
    FROM competitor_niches n LEFT JOIN ig_accounts a ON a.id = n.source_account_id WHERE n.id = ${id} AND ${inWs('n.workspace_id')}`;
  if (!n) throw new HttpError(404, 'Niche not found');
  return n;
}

// ---------------------------------------------------------------- competitors

export async function listCompetitors(nicheId: string) {
  await getNiche(nicheId);
  return sql`
    SELECT c.*,
      (SELECT count(*)::int FROM competitor_posts p WHERE p.competitor_id = c.id) AS post_count,
      (SELECT count(*)::int FROM competitor_posts p WHERE p.competitor_id = c.id AND p.is_outlier) AS outlier_count,
      (SELECT max(p.outlier_score) FROM competitor_posts p WHERE p.competitor_id = c.id) AS best_score
    FROM competitors c WHERE c.niche_id = ${nicheId}
    ORDER BY (c.status = 'paused'), c.followers_count DESC NULLS LAST, c.created_at`;
}

async function ownUsernames(platform: string) {
  const rows =
    platform === 'tiktok'
      ? await sql<{ u: string }[]>`SELECT lower(username) AS u FROM tiktok_accounts`
      : platform === 'youtube'
        ? await sql<{ u: string }[]>`SELECT lower(handle) AS u FROM youtube_channels WHERE handle IS NOT NULL UNION SELECT channel_id FROM youtube_channels`
        : await sql<{ u: string }[]>`SELECT lower(username) AS u FROM ig_accounts`;
  return new Set(rows.map((r) => r.u));
}

/** Add pages by username or profile link. Returns which were added, already there, or invalid. */
export async function addCompetitors(nicheId: string, raw: string[], source = 'manual') {
  const niche = await getNiche(nicheId);
  const own = await ownUsernames(niche.platform);
  const added: string[] = [];
  const existing: string[] = [];
  const invalid: string[] = [];
  const skippedOwn: string[] = [];
  for (const r of raw.slice(0, 200)) {
    const u = normalizeRef(r, niche.platform);
    if (!u) {
      if (String(r).trim()) invalid.push(String(r).trim().slice(0, 60));
      continue;
    }
    if (own.has(u) || own.has(u.toLowerCase())) {
      skippedOwn.push(u);
      continue;
    }
    const rows = await sql`
      INSERT INTO competitors (niche_id, username, source) VALUES (${nicheId}, ${u}, ${source})
      ON CONFLICT (niche_id, lower(username)) DO NOTHING RETURNING id`;
    (rows.length ? added : existing).push(u);
  }
  return { added, existing, invalid, skipped_own_accounts: skippedOwn };
}

export async function updateCompetitor(id: string, patch: { status?: string }) {
  if (patch.status !== undefined && !['active', 'paused'].includes(patch.status)) throw new HttpError(400, 'status must be active or paused');
  const [c] = await sql`UPDATE competitors SET status = coalesce(${patch.status ?? null}, status), status_message = NULL, updated_at = now()
    WHERE id = ${id} AND niche_id IN (SELECT id FROM competitor_niches WHERE ${inWs('workspace_id')}) RETURNING *`;
  if (!c) throw new HttpError(404, 'Competitor not found');
  return c;
}

export async function deleteCompetitor(id: string) {
  const r = await sql`DELETE FROM competitors WHERE id = ${id} AND niche_id IN (SELECT id FROM competitor_niches WHERE ${inWs('workspace_id')}) RETURNING id`;
  if (!r.length) throw new HttpError(404, 'Competitor not found');
  return { ok: true };
}

export async function resolveCompetitor(ref: string, nicheId?: string) {
  const u = (normalizeUsername(ref) ?? normalizeYouTubeRef(ref) ?? '').toLowerCase();
  const rows = await sql`
    SELECT * FROM competitors WHERE (id::text = ${ref} OR lower(username) = ${u} OR ig_user_id = ${ref.trim()})
      AND (${nicheId ?? null}::uuid IS NULL OR niche_id = ${nicheId ?? null}::uuid)
      AND niche_id IN (SELECT id FROM competitor_niches WHERE ${inWs('workspace_id')})
    ORDER BY created_at LIMIT 1`;
  if (!rows[0]) throw new HttpError(404, `Competitor "${ref}" not found`);
  return rows[0];
}

// ---------------------------------------------------------------- posts & outliers

const SORTS: Record<string, string> = {
  score: 'p.outlier_score DESC NULLS LAST, p.posted_at DESC',
  recent: 'p.posted_at DESC NULLS LAST',
  views: 'p.view_count DESC NULLS LAST',
  engagement: 'p.engagement DESC',
};

export async function listPosts(opts: {
  nicheId?: string;
  competitorId?: string;
  outliersOnly?: boolean;
  sinceDays?: number;
  minScore?: number;
  limit?: number;
  sort?: string;
}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const sinceDays = opts.sinceDays && opts.sinceDays > 0 ? Math.min(opts.sinceDays, 3650) : null;
  const order = SORTS[opts.sort ?? 'score'] ?? SORTS.score!;
  return sql`
    SELECT p.id, p.niche_id, n.name AS niche, n.platform, p.competitor_id, c.username, c.followers_count AS competitor_followers,
      p.permalink, p.shortcode, p.media_type, p.product_type, p.caption, p.hashtags, p.mentions, p.posted_at,
      p.like_count, p.comments_count, p.view_count, p.engagement, p.engagement_rate, p.metric, p.outlier_score,
      p.is_outlier, p.outlier_since, p.media_url, p.thumbnail_url, p.data_source, p.first_seen_at, p.updated_at
    FROM competitor_posts p
    JOIN competitors c ON c.id = p.competitor_id
    JOIN competitor_niches n ON n.id = p.niche_id
    WHERE (${opts.nicheId ?? null}::uuid IS NULL OR p.niche_id = ${opts.nicheId ?? null}::uuid)
      AND (${opts.competitorId ?? null}::uuid IS NULL OR p.competitor_id = ${opts.competitorId ?? null}::uuid)
      AND (${!!opts.outliersOnly} = false OR p.is_outlier)
      AND (${sinceDays}::int IS NULL OR p.posted_at > now() - make_interval(days => ${sinceDays}::int))
      AND (${opts.minScore ?? null}::numeric IS NULL OR p.outlier_score >= ${opts.minScore ?? null}::numeric)
      AND ${inWs('n.workspace_id')}
    ORDER BY ${sql.unsafe(order)}
    LIMIT ${limit}`;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const MIN_BASELINE = 5;
const BASELINE_POSTS = 50;

/** Score every saved post of one competitor against its own median. */
export async function rescoreCompetitor(competitorId: string, niche: Pick<NicheRow, 'outlier_threshold' | 'min_post_age_hours'> & { platform?: string }) {
  const posts = await sql<{ id: string; posted_at: Date | null; engagement: number; view_count: number | null; is_outlier: boolean; product_type: string | null }[]>`
    SELECT id, posted_at, engagement, view_count, is_outlier, product_type FROM competitor_posts
    WHERE competitor_id = ${competitorId} ORDER BY posted_at DESC NULLS LAST LIMIT ${BASELINE_POSTS}`;
  const cutoff = Date.now() - niche.min_post_age_hours * 3600_000;
  // YouTube Shorts and long videos get very different views: each format is compared with its own median
  const groupOf = (p: { product_type: string | null }) => (niche.platform === 'youtube' ? p.product_type ?? 'VIDEO' : 'all');
  const baselines = new Map<string, { medEng: number | null; medViews: number | null }>();
  for (const g of new Set(posts.map(groupOf))) {
    const mature = posts.filter((p) => groupOf(p) === g && (!p.posted_at || new Date(p.posted_at).getTime() <= cutoff));
    const engSamples = mature.map((p) => p.engagement);
    const viewSamples = mature.filter((p) => p.view_count != null && p.view_count > 0).map((p) => p.view_count!);
    baselines.set(g, {
      medEng: engSamples.length >= MIN_BASELINE ? median(engSamples) : null,
      medViews: viewSamples.length >= MIN_BASELINE ? median(viewSamples) : null,
    });
  }
  const main = niche.platform === 'youtube'
    ? [...baselines.entries()].sort((a, b) => posts.filter((p) => groupOf(p) === b[0]).length - posts.filter((p) => groupOf(p) === a[0]).length)[0]?.[1]
    : baselines.get('all');
  const medEng = main?.medEng ?? null;
  const medViews = main?.medViews ?? null;
  const threshold = Number(niche.outlier_threshold);
  let outliers = 0;
  for (const p of posts) {
    const { medEng, medViews } = baselines.get(groupOf(p)) ?? { medEng: null, medViews: null };
    // Score on views (Reels/videos) and on likes + comments; the higher one counts
    let metric: string | null = null;
    let score: number | null = null;
    if (p.view_count != null && p.view_count > 0 && medViews && medViews > 0) {
      metric = 'views';
      score = p.view_count / medViews;
    }
    if (medEng != null) {
      const e = p.engagement / Math.max(medEng, 1);
      if (score == null || e > score) {
        metric = 'engagement';
        score = e;
      }
    }
    const isOutlier = score != null && score >= threshold;
    if (isOutlier) outliers++;
    await sql`
      UPDATE competitor_posts SET metric = ${metric}, outlier_score = ${score == null ? null : Math.round(score * 100) / 100},
        is_outlier = ${isOutlier}, outlier_since = CASE WHEN ${isOutlier} THEN coalesce(outlier_since, now()) ELSE NULL END
      WHERE id = ${p.id}`;
  }
  await sql`UPDATE competitors SET median_engagement = ${medEng}, median_views = ${medViews}, updated_at = now() WHERE id = ${competitorId}`;
  return outliers;
}

export async function rescoreNiche(nicheId: string) {
  const n = await getNiche(nicheId);
  const cs = await sql<{ id: string }[]>`SELECT id FROM competitors WHERE niche_id = ${nicheId}`;
  let total = 0;
  for (const c of cs) total += await rescoreCompetitor(c.id, n);
  return total;
}

// ---------------------------------------------------------------- normalized data from either source

interface ProfileData {
  ig_user_id?: string | null;
  name?: string | null;
  biography?: string | null;
  website?: string | null;
  profile_picture_url?: string | null;
  followers_count?: number | null;
  follows_count?: number | null;
  media_count?: number | null;
  is_business?: boolean | null;
  category?: string | null;
  is_private?: boolean;
}

interface PostData {
  key: string;
  shortcode: string | null;
  permalink: string | null;
  media_type: string | null;
  product_type: string | null;
  caption: string | null;
  posted_at: string | null;
  like_count: number | null;
  comments_count: number | null;
  view_count: number | null;
  media_url: string | null;
  thumbnail_url: string | null;
  raw: any;
}

function shortcodeFrom(url?: string | null): string | null {
  const m = String(url ?? '').match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1]! : null;
}

function intOrNull(v: unknown): number | null {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) || n < 0 ? null : Math.round(n);
}

export function extractTags(caption: string | null | undefined) {
  const c = caption ?? '';
  const hashtags = [...new Set([...c.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]!.toLowerCase()))].slice(0, 60);
  const mentions = [...new Set([...c.matchAll(/@([A-Za-z0-9._]+)/g)].map((m) => m[1]!.replace(/\.$/, '').toLowerCase()))].slice(0, 60);
  return { hashtags, mentions };
}

function officialPost(m: any): PostData {
  const shortcode = shortcodeFrom(m.permalink);
  return {
    key: shortcode ?? String(m.id),
    shortcode,
    permalink: m.permalink ?? null,
    media_type: m.media_type ?? null,
    product_type: m.media_product_type ?? null,
    caption: m.caption ?? null,
    posted_at: m.timestamp ?? null,
    like_count: intOrNull(m.like_count),
    comments_count: intOrNull(m.comments_count),
    view_count: intOrNull(m.view_count),
    media_url: m.media_url ?? null,
    thumbnail_url: m.thumbnail_url ?? (m.media_type === 'IMAGE' ? m.media_url ?? null : null),
    raw: m,
  };
}

const APIFY_TYPES: Record<string, string> = { Image: 'IMAGE', Video: 'VIDEO', Sidecar: 'CAROUSEL_ALBUM' };

export function apifyPost(p: any): PostData | null {
  const shortcode = p.shortCode ?? shortcodeFrom(p.url);
  const key = shortcode ?? (p.id ? String(p.id) : null);
  if (!key) return null;
  const pt = String(p.productType ?? '').toLowerCase();
  return {
    key,
    shortcode: shortcode ?? null,
    permalink: p.url ?? (shortcode ? `https://www.instagram.com/p/${shortcode}/` : null),
    media_type: APIFY_TYPES[p.type] ?? (p.type ? String(p.type).toUpperCase() : null),
    product_type: pt === 'clips' ? 'REELS' : pt === 'igtv' ? 'IGTV' : pt ? 'FEED' : null,
    caption: p.caption ?? null,
    posted_at: p.timestamp ?? null,
    like_count: intOrNull(p.likesCount),
    comments_count: intOrNull(p.commentsCount),
    view_count: intOrNull(p.videoPlayCount ?? p.videoViewCount ?? p.igPlayCount),
    media_url: p.videoUrl ?? p.displayUrl ?? null,
    thumbnail_url: p.displayUrl ?? null,
    raw: p,
  };
}

function apifyProfile(d: any): ProfileData {
  return {
    ig_user_id: d.id ? String(d.id) : null,
    name: d.fullName ?? null,
    biography: d.biography ?? null,
    website: d.externalUrl ?? null,
    profile_picture_url: d.profilePicUrlHD ?? d.profilePicUrl ?? null,
    followers_count: intOrNull(d.followersCount),
    follows_count: intOrNull(d.followsCount),
    media_count: intOrNull(d.postsCount),
    is_business: d.isBusinessAccount ?? null,
    category: d.businessCategoryName ?? null,
    is_private: !!d.private,
  };
}

async function saveProfile(competitorId: string, p: ProfileData, source: 'official' | 'apify') {
  await sql`
    UPDATE competitors SET
      ig_user_id = coalesce(${p.ig_user_id ?? null}, ig_user_id),
      name = coalesce(${p.name ?? null}, name),
      biography = coalesce(${p.biography ?? null}, biography),
      website = coalesce(${p.website ?? null}, website),
      profile_picture_url = coalesce(${p.profile_picture_url ?? null}, profile_picture_url),
      followers_count = coalesce(${p.followers_count ?? null}, followers_count),
      follows_count = coalesce(${p.follows_count ?? null}, follows_count),
      media_count = coalesce(${p.media_count ?? null}, media_count),
      is_business = coalesce(${p.is_business ?? null}, is_business),
      category = coalesce(${p.category ?? null}, category),
      data_source = ${source}, status = 'active', status_message = NULL, last_scanned_at = now(), updated_at = now()
    WHERE id = ${competitorId}`;
}

async function savePosts(c: { id: string; niche_id: string }, followers: number | null, posts: PostData[], source: 'official' | 'apify') {
  let saved = 0;
  for (const p of posts) {
    const tags = extractTags(p.caption);
    const hashtags = p.raw?.hashtags?.length ? p.raw.hashtags.map((h: string) => String(h).toLowerCase()) : tags.hashtags;
    const mentions = p.raw?.mentions?.length ? p.raw.mentions.map((h: string) => String(h).toLowerCase()) : tags.mentions;
    const engagement = (p.like_count ?? 0) + (p.comments_count ?? 0);
    const rate = followers && followers > 0 ? Math.round((engagement / followers) * 100000) / 100000 : null;
    await sql`
      INSERT INTO competitor_posts (competitor_id, niche_id, media_id, shortcode, permalink, media_type, product_type, caption,
        hashtags, mentions, posted_at, like_count, comments_count, view_count, engagement, engagement_rate, media_url, thumbnail_url,
        data_source, raw)
      VALUES (${c.id}, ${c.niche_id}, ${p.key}, ${p.shortcode}, ${p.permalink}, ${p.media_type}, ${p.product_type}, ${p.caption},
        ${hashtags}, ${mentions}, ${p.posted_at}, ${p.like_count}, ${p.comments_count}, ${p.view_count}, ${engagement}, ${rate},
        ${p.media_url}, ${p.thumbnail_url}, ${source}, ${sql.json(p.raw ?? {})})
      ON CONFLICT (competitor_id, media_id) DO UPDATE SET
        permalink = coalesce(EXCLUDED.permalink, competitor_posts.permalink),
        caption = coalesce(EXCLUDED.caption, competitor_posts.caption),
        hashtags = EXCLUDED.hashtags, mentions = EXCLUDED.mentions,
        like_count = coalesce(EXCLUDED.like_count, competitor_posts.like_count),
        comments_count = coalesce(EXCLUDED.comments_count, competitor_posts.comments_count),
        view_count = coalesce(EXCLUDED.view_count, competitor_posts.view_count),
        engagement = GREATEST(EXCLUDED.engagement, CASE WHEN EXCLUDED.like_count IS NULL THEN competitor_posts.engagement ELSE 0 END),
        engagement_rate = EXCLUDED.engagement_rate,
        media_url = coalesce(EXCLUDED.media_url, competitor_posts.media_url),
        thumbnail_url = coalesce(EXCLUDED.thumbnail_url, competitor_posts.thumbnail_url),
        media_type = coalesce(EXCLUDED.media_type, competitor_posts.media_type),
        product_type = coalesce(EXCLUDED.product_type, competitor_posts.product_type),
        data_source = EXCLUDED.data_source, raw = EXCLUDED.raw, updated_at = now()`;
    saved++;
  }
  return saved;
}

// ---------------------------------------------------------------- official API (Business Discovery)

/** Accounts that can call Business Discovery: Unified login (graph.facebook.com) accounts that are active */
async function officialAccount(niche: NicheRow): Promise<IgAccountRow | null> {
  const rows = await sql<IgAccountRow[]>`
    SELECT * FROM ig_accounts WHERE status = 'active' AND api_host = 'facebook' AND workspace_id = ${niche.workspace_id}
    ORDER BY (id = ${niche.source_account_id ?? null}::uuid) DESC NULLS LAST, created_at LIMIT 1`;
  return rows[0] ?? null;
}

let viewCountSupported = true;
const MEDIA_FIELDS = () =>
  `id,caption,comments_count,like_count,${viewCountSupported ? 'view_count,' : ''}media_type,media_product_type,permalink,timestamp,media_url,thumbnail_url`;
const PROFILE_FIELDS = 'id,username,name,biography,website,profile_picture_url,followers_count,follows_count,media_count';

/** Read a public business/creator account's profile and latest posts. */
export async function businessDiscovery(acc: IgAccountRow, username: string, postLimit: number, counter?: { calls: number }) {
  const client = clientFor(acc);
  const posts: any[] = [];
  let profile: any = null;
  let after: string | undefined;
  for (let page = 0; page < 5 && (page === 0 || posts.length < postLimit); page++) {
    const lim = Math.min(50, postLimit - posts.length);
    const mediaEdge = lim > 0 ? `media${after ? `.after(${after})` : ''}.limit(${lim}){${MEDIA_FIELDS()}}` : '';
    const inner = page === 0 ? [PROFILE_FIELDS, mediaEdge].filter(Boolean).join(',') : mediaEdge;
    const fields = `business_discovery.username(${username}){${inner}}`;
    let res: any;
    try {
      if (counter) counter.calls++;
      res = await client.get(acc.ig_id, { fields });
    } catch (err) {
      if (err instanceof GraphError && viewCountSupported && /view_count/i.test(err.message)) {
        viewCountSupported = false;
        page--;
        continue;
      }
      throw err;
    }
    const bd = res?.business_discovery;
    if (!bd) break;
    if (page === 0) profile = bd;
    if (lim <= 0) break;
    const data = bd.media?.data ?? [];
    posts.push(...data);
    after = bd.media?.paging?.cursors?.after;
    if (!after || !data.length) break;
  }
  return { profile, posts: posts.slice(0, postLimit) };
}

/** Graph errors that mean "this page can't be read with Business Discovery" (personal account, not found, age-gated) */
function isNotReadable(err: unknown) {
  if (!(err instanceof GraphError)) return false;
  if (err.isAuthError || err.isRateLimit) return false;
  return err.code === 110 || err.code === 100 || err.subcode === 2207013 || /cannot be found|does not exist|business|creator|invalid user/i.test(err.message);
}

// ---------------------------------------------------------------- discovery

export async function requestDiscovery(nicheId: string, trigger = 'manual') {
  const n = await getNiche(nicheId);
  if (n.discovery_status === 'running') return { queued: false, message: 'Discovery is already running' };
  await sql`UPDATE competitor_niches SET discovery_status = 'queued', discovery_message = NULL WHERE id = ${nicheId}`;
  await enqueue('competitors.discover', { nicheId, trigger }, { maxAttempts: 2, dedupeKey: `competitors.discover:${nicheId}` });
  return { queued: true };
}

interface Candidate {
  username: string;
  order: number;
  hits: number;
  source: string;
  profile?: ProfileData;
}

async function startScanRow(nicheId: string, kind: 'discovery' | 'scan', trigger: string) {
  const [r] = await sql<{ id: string }[]>`INSERT INTO competitor_scans (niche_id, kind, trigger) VALUES (${nicheId}, ${kind}, ${trigger}) RETURNING id`;
  return r!.id;
}

async function finishScanRow(id: string, s: Record<string, unknown>) {
  await sql`
    UPDATE competitor_scans SET status = ${String(s.status)}, profiles_checked = ${Number(s.profiles_checked ?? 0)},
      competitors_added = ${Number(s.competitors_added ?? 0)}, posts_saved = ${Number(s.posts_saved ?? 0)},
      outliers_found = ${Number(s.outliers_found ?? 0)}, official_calls = ${Number(s.official_calls ?? 0)},
      apify_runs = ${Number(s.apify_runs ?? 0)}, apify_cost_usd = ${Number(s.apify_cost_usd ?? 0)},
      message = ${(s.message as string) ?? null}, finished_at = now()
    WHERE id = ${id}`;
}

export async function runDiscovery(nicheId: string, trigger = 'manual') {
  const n = await getNiche(nicheId);
  if (n.platform === 'tiktok') return runTikTokDiscovery(n, trigger);
  if (n.platform === 'youtube') return runYouTubeDiscovery(n, trigger);
  const scanId = await startScanRow(nicheId, 'discovery', trigger);
  await sql`UPDATE competitor_niches SET discovery_status = 'running', discovery_message = NULL WHERE id = ${nicheId}`;
  const stats = { status: 'done', profiles_checked: 0, competitors_added: 0, official_calls: 0, apify_runs: 0, apify_cost_usd: 0, message: '' as string };
  try {
    const [{ have }] = (await sql`SELECT count(*)::int AS have FROM competitors WHERE niche_id = ${nicheId} AND status <> 'paused'`) as any;
    const needed = n.target_count - have;
    if (needed <= 0) {
      stats.message = `Already tracking ${have} of ${n.target_count} pages`;
      return stats;
    }
    let s: apify.ApifySettings;
    try {
      s = await apify.requireApify('discovery', n.workspace_id);
    } catch (err) {
      if (err instanceof apify.ApifyUnavailable) {
        stats.status = 'error';
        stats.message = `Can't search Instagram by niche without Apify: ${err.message}. You can still add competitor usernames by hand.`;
        return stats;
      }
      throw err;
    }

    const known = new Set((await sql<{ u: string }[]>`SELECT lower(username) AS u FROM competitors WHERE niche_id = ${nicheId}`).map((r) => r.u));
    const own = new Set((await sql<{ u: string }[]>`SELECT lower(username) AS u FROM ig_accounts`).map((r) => r.u));
    const cands = new Map<string, Candidate>();
    let order = 0;
    const consider = (rawU: unknown, source: string, profile?: ProfileData) => {
      const u = normalizeUsername(String(rawU ?? ''));
      if (!u || known.has(u) || own.has(u)) return;
      const c = cands.get(u);
      if (c) {
        c.hits++;
        if (profile && !c.profile) c.profile = profile;
      } else cands.set(u, { username: u, order: order++, hits: 1, source, profile });
    };
    const track = (r: apify.ApifyRunResult) => {
      stats.apify_runs++;
      stats.apify_cost_usd += r.costUsd;
    };

    // 1) profile search by keyword
    const perKeyword = Math.min(250, Math.max(10, Math.ceil((needed * 3) / Math.max(1, n.keywords.length))));
    for (const kw of n.keywords.slice(0, 5)) {
      const r = await apify.runActor(s, { search: kw, searchType: 'user', searchLimit: perKeyword, resultsType: 'details', resultsLimit: 1 }, { maxItems: perKeyword });
      track(r);
      for (const it of r.items) {
        if (it.error) continue;
        consider(it.username ?? it.ownerUsername, 'apify_search', it.username ? apifyProfile(it) : undefined);
      }
      try {
        s = await apify.requireApify('discovery', n.workspace_id); // stop when the budget runs out
      } catch {
        break;
      }
    }
    // 2) owners of recent posts under the niche hashtags
    for (const tag of n.hashtags.slice(0, 5)) {
      if (cands.size >= needed * 4) break;
      try {
        s = await apify.requireApify('discovery', n.workspace_id);
      } catch {
        break;
      }
      const limit = Math.min(200, Math.max(20, needed * 4));
      const r = await apify.runActor(
        s,
        { directUrls: [`https://www.instagram.com/explore/tags/${encodeURIComponent(tag.toLowerCase())}/`], resultsType: 'posts', resultsLimit: limit },
        { maxItems: limit },
      );
      track(r);
      for (const it of r.items) if (!it.error) consider(it.ownerUsername, 'apify_hashtag');
    }

    // 3) fill in follower counts: free through Business Discovery, otherwise one Apify "details" run
    const list = [...cands.values()].sort((a, b) => b.hits - a.hits || a.order - b.order).slice(0, Math.min(100, needed * 4));
    const acc = await officialAccount(n);
    const missing: Candidate[] = [];
    for (const c of list) {
      if (c.profile?.followers_count != null) continue;
      if (acc) {
        const counter = { calls: 0 };
        try {
          const { profile } = await businessDiscovery(acc, c.username, 0, counter);
          if (profile) {
            c.profile = { ig_user_id: profile.id, name: profile.name, biography: profile.biography, website: profile.website, profile_picture_url: profile.profile_picture_url, followers_count: profile.followers_count, follows_count: profile.follows_count, media_count: profile.media_count, is_business: true };
            continue;
          }
        } catch (err) {
          if (err instanceof GraphError && err.isRateLimit) {
            logger.warn('business discovery rate limited during discovery');
          } else if (!isNotReadable(err)) logger.warn({ err: (err as Error).message }, 'business discovery failed');
        } finally {
          stats.official_calls += counter.calls;
        }
        await sleep(SCAN_GAP_MS);
      }
      missing.push(c);
    }
    if (missing.length) {
      try {
        s = await apify.requireApify('discovery', n.workspace_id);
        const r = await apify.runActor(
          s,
          { directUrls: missing.map((c) => `https://www.instagram.com/${c.username}/`), resultsType: 'details', resultsLimit: 1 },
          { maxItems: missing.length },
        );
        track(r);
        for (const it of r.items) {
          const c = cands.get(normalizeUsername(it.username ?? '') ?? '');
          if (c && !it.error) c.profile = apifyProfile(it);
        }
      } catch (err) {
        if (!(err instanceof apify.ApifyUnavailable)) throw err;
      }
    }

    // 4) keep the pages that fit the follower range
    const fits = list.filter((c) => {
      const f = c.profile?.followers_count;
      stats.profiles_checked++;
      return f != null && !c.profile?.is_private && f >= n.min_followers && (n.max_followers == null || f <= n.max_followers);
    });
    for (const c of fits.slice(0, needed)) {
      const [row] = await sql<{ id: string }[]>`
        INSERT INTO competitors (niche_id, username, source) VALUES (${nicheId}, ${c.username}, ${c.source})
        ON CONFLICT (niche_id, lower(username)) DO NOTHING RETURNING id`;
      if (!row) continue;
      if (c.profile) {
        await saveProfile(row.id, c.profile, c.source.startsWith('apify') && !c.profile.is_business ? 'apify' : 'official');
        await sql`UPDATE competitors SET last_scanned_at = NULL WHERE id = ${row.id}`;
      }
      stats.competitors_added++;
    }
    const nowHave = have + stats.competitors_added;
    stats.message =
      nowHave >= n.target_count
        ? `Found ${stats.competitors_added} new pages; tracking ${nowHave} of ${n.target_count}`
        : `Found ${stats.competitors_added} new pages; tracking ${nowHave} of ${n.target_count}. Try more keywords or hashtags, a lower minimum follower count, or add usernames by hand.`;
    if (stats.competitors_added > 0) await requestScan(nicheId, trigger);
    return stats;
  } catch (err: any) {
    stats.status = 'error';
    stats.message = String(err?.message ?? err).slice(0, 500);
    logger.warn({ nicheId, err: stats.message }, 'competitor discovery failed');
    return stats;
  } finally {
    stats.apify_cost_usd = Math.round(stats.apify_cost_usd * 10000) / 10000;
    await finishScanRow(scanId, stats);
    await sql`
      UPDATE competitor_niches SET discovery_status = ${stats.status === 'error' ? 'error' : 'done'}, discovery_message = ${stats.message || null},
        last_discovery_at = now(), updated_at = now() WHERE id = ${nicheId}`;
  }
}

// ---------------------------------------------------------------- scanning

/** Pause between Business Discovery calls so a scan stays far below Meta's per-account rate limit */
export let SCAN_GAP_MS = Number(process.env.COMPETITOR_SCAN_GAP_MS ?? 2000);
export function setScanGapForTests(ms: number) {
  SCAN_GAP_MS = ms;
}
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export async function requestScan(nicheId: string, trigger = 'manual', opts: { delayMs?: number; onlyIds?: string[] } = {}) {
  const n = await getNiche(nicheId);
  if (n.scan_status === 'running' && !opts.onlyIds) return { queued: false, message: 'A scan is already running' };
  if (opts.onlyIds) await sql`UPDATE competitor_niches SET scan_status = 'queued' WHERE id = ${nicheId}`;
  else await sql`UPDATE competitor_niches SET scan_status = 'queued', scan_message = NULL WHERE id = ${nicheId}`;
  const key = `competitors.scan:${nicheId}`;
  const payload = { nicheId, trigger, onlyIds: opts.onlyIds ?? null };
  if (!opts.onlyIds) {
    // A full scan replaces a queued partial retry (e.g. after Meta's rate limit) and runs now
    const moved = await sql`
      UPDATE jobs SET payload = ${sql.json(payload)}, run_at = now() + ${(opts.delayMs ?? 0) + ' milliseconds'}::interval
      WHERE dedupe_key = ${key} AND status = 'pending' RETURNING id`;
    if (moved.length) return { queued: true };
  }
  await enqueue('competitors.scan', payload, { maxAttempts: 2, delayMs: opts.delayMs, dedupeKey: key });
  return { queued: true };
}

export async function runScan(nicheId: string, trigger = 'manual', onlyIds: string[] | null = null) {
  const n = await getNiche(nicheId);
  if (n.platform === 'tiktok') return runTikTokScan(n, trigger, onlyIds);
  if (n.platform === 'youtube') return runYouTubeScan(n, trigger, onlyIds);
  const scanId = await startScanRow(nicheId, 'scan', trigger);
  await sql`UPDATE competitor_niches SET scan_status = 'running', scan_message = NULL WHERE id = ${nicheId}`;
  const stats = { status: 'done', profiles_checked: 0, posts_saved: 0, outliers_found: 0, official_calls: 0, apify_runs: 0, apify_cost_usd: 0, message: '' };
  const problems: string[] = [];
  let retryIds: string[] = [];
  try {
    const comps = await sql<CompetitorRow[]>`
      SELECT id, niche_id, username, followers_count, status FROM competitors
      WHERE niche_id = ${nicheId} AND status <> 'paused' AND (${onlyIds}::uuid[] IS NULL OR id = ANY(${onlyIds}::uuid[]))
      ORDER BY last_scanned_at NULLS FIRST, created_at`;
    if (!comps.length) {
      stats.message = 'No competitors to scan yet. Add usernames or run Find competitors.';
      return stats;
    }
    const acc = await officialAccount(n);
    const fallback: CompetitorRow[] = [];
    let rateLimited = false;
    const counter = { calls: 0 };
    for (const c of comps) {
      if (rateLimited) {
        retryIds.push(c.id);
        continue;
      }
      if (!acc) {
        fallback.push(c);
        continue;
      }
      try {
        const { profile, posts } = await businessDiscovery(acc, c.username, n.posts_per_scan, counter);
        if (!profile) throw new GraphError('Page not returned', 404, {});
        const followers = intOrNull(profile.followers_count);
        await saveProfile(c.id, { ig_user_id: profile.id, name: profile.name, biography: profile.biography, website: profile.website, profile_picture_url: profile.profile_picture_url, followers_count: followers, follows_count: profile.follows_count, media_count: profile.media_count, is_business: true }, 'official');
        stats.posts_saved += await savePosts(c, followers ?? c.followers_count, posts.map(officialPost), 'official');
        stats.profiles_checked++;
      } catch (err) {
        if (err instanceof GraphError && err.isRateLimit) {
          rateLimited = true;
          retryIds.push(c.id);
          continue;
        }
        if (err instanceof GraphError && err.isAuthError) {
          problems.push(`@${acc.username}'s Instagram login expired, so the official API can't be used; reconnect it in Accounts`);
          fallback.push(c, ...comps.slice(comps.indexOf(c) + 1));
          break;
        }
        if (isNotReadable(err)) fallback.push(c);
        else {
          problems.push(`@${c.username}: ${(err as Error).message}`);
          await sql`UPDATE competitors SET status = 'error', status_message = ${(err as Error).message.slice(0, 300)}, updated_at = now() WHERE id = ${c.id}`;
        }
      }
      await sleep(SCAN_GAP_MS);
    }
    stats.official_calls = counter.calls;

    // Pages the official API can't read: one batched Apify run (profile details incl. latest posts, plus more posts if needed)
    if (fallback.length) {
      let s: apify.ApifySettings | null = null;
      try {
        s = await apify.requireApify('scan', n.workspace_id);
      } catch (err) {
        if (!(err instanceof apify.ApifyUnavailable)) throw err;
        const why = acc ? 'are personal accounts or not public' : 'need a Unified-login account for the official API';
        problems.push(`${fallback.length} page(s) ${why}, and ${err.message.charAt(0).toLowerCase() + err.message.slice(1)}`);
        for (const c of fallback) {
          await sql`UPDATE competitors SET status = 'error', status_message = ${acc ? 'Not readable with the official API (personal or private account?) and Apify is not available' : 'No account that can use the official API, and Apify is not available'}, updated_at = now() WHERE id = ${c.id}`;
        }
      }
      if (s) {
        const byUser = new Map(fallback.map((c) => [c.username.toLowerCase(), c]));
        const urls = fallback.map((c) => `https://www.instagram.com/${c.username}/`);
        const details = await apify.runActor(s, { directUrls: urls, resultsType: 'details', resultsLimit: 1 }, { maxItems: fallback.length });
        stats.apify_runs++;
        stats.apify_cost_usd += details.costUsd;
        const postsBy = new Map<string, PostData[]>();
        const followersBy = new Map<string, number | null>();
        const seen = new Set<string>();
        for (const d of details.items) {
          const u = normalizeUsername(d.username ?? d.inputUrl ?? '') ?? '';
          const c = byUser.get(u);
          if (!c) continue;
          seen.add(u);
          if (d.error || d.private) {
            await sql`UPDATE competitors SET status = ${d.private ? 'private' : 'not_found'}, status_message = ${String(d.errorDescription ?? d.error ?? 'Private account').slice(0, 300)}, last_scanned_at = now(), updated_at = now() WHERE id = ${c.id}`;
            byUser.delete(u);
            continue;
          }
          const prof = apifyProfile(d);
          await saveProfile(c.id, prof, 'apify');
          followersBy.set(u, prof.followers_count ?? c.followers_count);
          postsBy.set(u, (d.latestPosts ?? []).map(apifyPost).filter(Boolean) as PostData[]);
        }
        for (const [u, c] of byUser) {
          if (!seen.has(u)) await sql`UPDATE competitors SET status = 'not_found', status_message = 'Apify returned no data for this page', updated_at = now() WHERE id = ${c.id}`;
        }
        const live = [...byUser.keys()].filter((u) => seen.has(u));
        if (live.length && n.posts_per_scan > 12) {
          try {
            s = await apify.requireApify('scan', n.workspace_id);
            const max = live.length * n.posts_per_scan;
            const pr = await apify.runActor(s, { directUrls: live.map((u) => `https://www.instagram.com/${u}/`), resultsType: 'posts', resultsLimit: n.posts_per_scan }, { maxItems: max });
            stats.apify_runs++;
            stats.apify_cost_usd += pr.costUsd;
            for (const it of pr.items) {
              const u = normalizeUsername(it.ownerUsername ?? '') ?? '';
              const p = it.error ? null : apifyPost(it);
              if (p && postsBy.has(u)) postsBy.get(u)!.push(p);
            }
          } catch (err) {
            if (!(err instanceof apify.ApifyUnavailable)) throw err;
            problems.push(`Only the latest 12 posts were read for ${live.length} page(s): ${err.message}`);
          }
        }
        for (const u of live) {
          const c = byUser.get(u)!;
          const uniq = new Map<string, PostData>();
          for (const p of postsBy.get(u) ?? []) uniq.set(p.key, p);
          stats.posts_saved += await savePosts(c, followersBy.get(u) ?? null, [...uniq.values()].slice(0, n.posts_per_scan), 'apify');
          stats.profiles_checked++;
        }
      }
    }

    // Score posts of every competitor in this niche
    stats.outliers_found = await rescoreNiche(nicheId);
    if (retryIds.length) {
      stats.status = 'partial';
      problems.push(`Meta's rate limit was reached; ${retryIds.length} page(s) will be scanned again in 1 hour`);
    } else if (problems.length && stats.profiles_checked === 0) stats.status = 'error';
    else if (problems.length) stats.status = 'partial';
    stats.message = [`Scanned ${stats.profiles_checked} of ${comps.length} pages, ${stats.outliers_found} outlier posts`, ...problems].join('. ').slice(0, 1000);
    return stats;
  } catch (err: any) {
    stats.status = 'error';
    stats.message = String(err?.message ?? err).slice(0, 500);
    logger.warn({ nicheId, err: stats.message }, 'competitor scan failed');
    retryIds = [];
    return stats;
  } finally {
    stats.apify_cost_usd = Math.round(stats.apify_cost_usd * 10000) / 10000;
    await finishScanRow(scanId, stats);
    await sql`
      UPDATE competitor_niches SET scan_status = ${stats.status === 'error' ? 'error' : 'done'}, scan_message = ${stats.message || null},
        last_scan_at = now(), updated_at = now() WHERE id = ${nicheId}`;
    if (retryIds.length) await requestScan(nicheId, 'retry', { delayMs: 3600_000, onlyIds: retryIds });
  }
}

export async function listScans(nicheId?: string, limit = 20) {
  return sql`
    SELECT s.*, n.name AS niche FROM competitor_scans s JOIN competitor_niches n ON n.id = s.niche_id
    WHERE (${nicheId ?? null}::uuid IS NULL OR s.niche_id = ${nicheId ?? null}::uuid)
      AND ${inWs('n.workspace_id')}
    ORDER BY s.started_at DESC LIMIT ${Math.min(Math.max(limit, 1), 200)}`;
}

// ---------------------------------------------------------------- jobs

registerJob('competitors.discover', async (p: { nicheId: string; trigger?: string }) => {
  const exists = await sql`SELECT 1 FROM competitor_niches WHERE id = ${p.nicheId}`;
  if (!exists.length) return;
  await runDiscovery(p.nicheId, p.trigger);
});

registerJob('competitors.scan', async (p: { nicheId: string; trigger?: string; onlyIds?: string[] | null }) => {
  const exists = await sql`SELECT 1 FROM competitor_niches WHERE id = ${p.nicheId}`;
  if (!exists.length) return;
  await runScan(p.nicheId, p.trigger, p.onlyIds ?? null);
});

/** Every 10 minutes: start scans that are due and move next_scan_at forward */
export async function tick(now = new Date()) {
  const due = await sql<NicheRow[]>`
    SELECT * FROM competitor_niches WHERE active AND next_scan_at IS NOT NULL AND next_scan_at <= ${now}`;
  for (const n of due) {
    await sql`UPDATE competitor_niches SET next_scan_at = ${nextScanTime(n.scan_days, n.scan_hour, n.timezone, now)} WHERE id = ${n.id}`;
    if (n.scan_status !== 'running' && n.scan_status !== 'queued') await requestScan(n.id, 'schedule');
  }
  // Niches that are active but lost their next time (e.g. re-activated) get one
  await sql`UPDATE competitor_niches SET next_scan_at = NULL WHERE NOT active`;
  const missing = await sql<NicheRow[]>`SELECT * FROM competitor_niches WHERE active AND next_scan_at IS NULL`;
  for (const n of missing) await sql`UPDATE competitor_niches SET next_scan_at = ${nextScanTime(n.scan_days, n.scan_hour, n.timezone, now)} WHERE id = ${n.id}`;
  return due.length;
}

registerJob('competitors.tick', async () => {
  try {
    await tick();
  } finally {
    await enqueue('competitors.tick', {}, { delayMs: 10 * 60_000, dedupeKey: 'competitors.tick' });
  }
});

// ---------------------------------------------------------------- TikTok (Apify only: TikTok has no official API for other accounts)

function ttProfile(a: any): ProfileData {
  return {
    ig_user_id: a?.id ? String(a.id) : null,
    name: a?.nickName ?? a?.nickname ?? null,
    biography: a?.signature ?? null,
    website: a?.bioLink ?? null,
    profile_picture_url: a?.avatar ?? a?.originalAvatarUrl ?? null,
    followers_count: intOrNull(a?.fans ?? a?.followerCount),
    follows_count: intOrNull(a?.following ?? a?.followingCount),
    media_count: intOrNull(a?.video ?? a?.videoCount),
    is_business: a?.commerceUserInfo?.commerceUser ?? null,
    category: a?.commerceUserInfo?.category ?? null,
    is_private: !!a?.privateAccount,
  };
}

export function ttPost(p: any): PostData | null {
  const id = p?.id ? String(p.id) : null;
  if (!id) return null;
  const user = p.authorMeta?.name ?? null;
  const tags = Array.isArray(p.hashtags) ? p.hashtags.map((h: any) => String(h?.name ?? h).toLowerCase()).filter(Boolean) : undefined;
  const mentions = Array.isArray(p.mentions) ? p.mentions.map((m: any) => String(m?.username ?? m).replace(/^@/, '').toLowerCase()).filter(Boolean) : undefined;
  const posted = p.createTimeISO ?? (p.createTime ? new Date(Number(p.createTime) * 1000).toISOString() : null);
  return {
    key: id,
    shortcode: null,
    permalink: p.webVideoUrl ?? (user ? `https://www.tiktok.com/@${user}/video/${id}` : null),
    media_type: p.isSlideshow ? 'PHOTO' : 'VIDEO',
    product_type: 'TIKTOK',
    caption: p.text ?? null,
    posted_at: posted,
    like_count: intOrNull(p.diggCount),
    comments_count: intOrNull(p.commentCount),
    view_count: intOrNull(p.playCount),
    media_url: null,
    thumbnail_url: p.videoMeta?.coverUrl ?? p.covers?.default ?? null,
    raw: { id, shares: intOrNull(p.shareCount), saves: intOrNull(p.collectCount), duration: p.videoMeta?.duration ?? null, music: p.musicMeta?.musicName ?? null, is_pinned: !!p.isPinned, hashtags: tags ?? [], mentions: mentions ?? [] },
  };
}

async function runTikTokDiscovery(n: NicheRow, trigger: string) {
  const nicheId = n.id;
  const scanId = await startScanRow(nicheId, 'discovery', trigger);
  await sql`UPDATE competitor_niches SET discovery_status = 'running', discovery_message = NULL WHERE id = ${nicheId}`;
  const stats = { status: 'done', profiles_checked: 0, competitors_added: 0, official_calls: 0, apify_runs: 0, apify_cost_usd: 0, message: '' as string };
  try {
    const [{ have }] = (await sql`SELECT count(*)::int AS have FROM competitors WHERE niche_id = ${nicheId} AND status <> 'paused'`) as any;
    const needed = n.target_count - have;
    if (needed <= 0) {
      stats.message = `Already tracking ${have} of ${n.target_count} pages`;
      return stats;
    }
    let s: apify.ApifySettings;
    try {
      s = apify.forTikTok(await apify.requireApify('discovery', n.workspace_id));
    } catch (err) {
      if (err instanceof apify.ApifyUnavailable) {
        stats.status = 'error';
        stats.message = `Can't search TikTok by niche without Apify: ${err.message}. You can still add TikTok usernames by hand.`;
        return stats;
      }
      throw err;
    }
    const known = new Set((await sql<{ u: string }[]>`SELECT lower(username) AS u FROM competitors WHERE niche_id = ${nicheId}`).map((r) => r.u));
    const own = await ownUsernames('tiktok');
    const cands = new Map<string, Candidate>();
    let order = 0;
    const consider = (it: any, source: string) => {
      const u = normalizeUsername(String(it?.authorMeta?.name ?? ''));
      if (!u || known.has(u) || own.has(u)) return;
      const prof = ttProfile(it.authorMeta);
      const c = cands.get(u);
      if (c) {
        c.hits++;
        if (prof.followers_count != null) c.profile = prof;
      } else cands.set(u, { username: u, order: order++, hits: 1, source, profile: prof });
    };
    const track = (r: apify.ApifyRunResult) => {
      stats.apify_runs++;
      stats.apify_cost_usd += r.costUsd;
    };
    // 1) video search by keyword (owners of matching videos), 2) videos under the niche hashtags
    const perQuery = Math.min(200, Math.max(20, Math.ceil((needed * 4) / Math.max(1, n.keywords.length + n.hashtags.length))));
    const jobs: { input: Record<string, unknown>; source: string }[] = [
      ...n.keywords.slice(0, 5).map((kw) => ({ input: { searchQueries: [kw], searchSection: '/video', resultsPerPage: perQuery }, source: 'apify_search' })),
      ...n.hashtags.slice(0, 5).map((tag) => ({ input: { hashtags: [tag.toLowerCase()], resultsPerPage: perQuery }, source: 'apify_hashtag' })),
    ];
    for (const j of jobs) {
      if (cands.size >= needed * 6) break;
      try {
        s = apify.forTikTok(await apify.requireApify('discovery', n.workspace_id));
      } catch {
        break;
      }
      const r = await apify.runActor(s, { ...j.input, shouldDownloadVideos: false, shouldDownloadCovers: false }, { maxItems: perQuery });
      track(r);
      for (const it of r.items) if (!it.error) consider(it, j.source);
    }
    const list = [...cands.values()].sort((a, b) => b.hits - a.hits || a.order - b.order);
    const fits = list.filter((c) => {
      const f = c.profile?.followers_count;
      stats.profiles_checked++;
      return f != null && !c.profile?.is_private && f >= n.min_followers && (n.max_followers == null || f <= n.max_followers);
    });
    for (const c of fits.slice(0, needed)) {
      const [row] = await sql<{ id: string }[]>`
        INSERT INTO competitors (niche_id, username, source) VALUES (${nicheId}, ${c.username}, ${c.source})
        ON CONFLICT (niche_id, lower(username)) DO NOTHING RETURNING id`;
      if (!row) continue;
      if (c.profile) {
        await saveProfile(row.id, c.profile, 'apify');
        await sql`UPDATE competitors SET last_scanned_at = NULL WHERE id = ${row.id}`;
      }
      stats.competitors_added++;
    }
    const nowHave = have + stats.competitors_added;
    stats.message =
      nowHave >= n.target_count
        ? `Found ${stats.competitors_added} new TikTok pages; tracking ${nowHave} of ${n.target_count}`
        : `Found ${stats.competitors_added} new TikTok pages; tracking ${nowHave} of ${n.target_count}. Try more keywords or hashtags, a lower minimum follower count, or add usernames by hand.`;
    if (stats.competitors_added > 0) await requestScan(nicheId, trigger);
    return stats;
  } catch (err: any) {
    stats.status = 'error';
    stats.message = String(err?.message ?? err).slice(0, 500);
    logger.warn({ nicheId, err: stats.message }, 'tiktok competitor discovery failed');
    return stats;
  } finally {
    stats.apify_cost_usd = Math.round(stats.apify_cost_usd * 10000) / 10000;
    await finishScanRow(scanId, stats);
    await sql`
      UPDATE competitor_niches SET discovery_status = ${stats.status === 'error' ? 'error' : 'done'}, discovery_message = ${stats.message || null},
        last_discovery_at = now(), updated_at = now() WHERE id = ${nicheId}`;
  }
}

async function runTikTokScan(n: NicheRow, trigger: string, onlyIds: string[] | null) {
  const nicheId = n.id;
  const scanId = await startScanRow(nicheId, 'scan', trigger);
  await sql`UPDATE competitor_niches SET scan_status = 'running', scan_message = NULL WHERE id = ${nicheId}`;
  const stats = { status: 'done', profiles_checked: 0, posts_saved: 0, outliers_found: 0, official_calls: 0, apify_runs: 0, apify_cost_usd: 0, message: '' };
  const problems: string[] = [];
  try {
    const comps = await sql<CompetitorRow[]>`
      SELECT id, niche_id, username, followers_count, status FROM competitors
      WHERE niche_id = ${nicheId} AND status <> 'paused' AND (${onlyIds}::uuid[] IS NULL OR id = ANY(${onlyIds}::uuid[]))
      ORDER BY last_scanned_at NULLS FIRST, created_at`;
    if (!comps.length) {
      stats.message = 'No competitors to scan yet. Add TikTok usernames or run Find competitors.';
      return stats;
    }
    let s: apify.ApifySettings;
    try {
      s = apify.forTikTok(await apify.requireApify('scan', n.workspace_id));
    } catch (err) {
      if (err instanceof apify.ApifyUnavailable) {
        stats.status = 'error';
        stats.message = `TikTok pages can only be read through Apify: ${err.message}`;
        return stats;
      }
      throw err;
    }
    // batches keep each run below the per-run cost cap
    const batchSize = 10;
    for (let i = 0; i < comps.length; i += batchSize) {
      const batch = comps.slice(i, i + batchSize);
      if (i > 0) {
        try {
          s = apify.forTikTok(await apify.requireApify('scan', n.workspace_id));
        } catch (err) {
          problems.push(`${(err as Error).message}; ${comps.length - i} page(s) were not scanned`);
          break;
        }
      }
      const max = batch.length * n.posts_per_scan;
      const r = await apify.runActor(
        s,
        { profiles: batch.map((c) => c.username), resultsPerPage: n.posts_per_scan, profileScrapeSections: ['videos'], profileSorting: 'latest', excludePinnedPosts: false, shouldDownloadVideos: false, shouldDownloadCovers: false },
        { maxItems: max },
      );
      stats.apify_runs++;
      stats.apify_cost_usd += r.costUsd;
      const byUser = new Map<string, { profile: ProfileData | null; posts: PostData[] }>();
      for (const it of r.items) {
        if (it.error) continue;
        const u = normalizeUsername(String(it.authorMeta?.name ?? it.input ?? ''));
        if (!u) continue;
        const e = byUser.get(u) ?? { profile: null, posts: [] };
        if (it.authorMeta) e.profile = ttProfile(it.authorMeta);
        const p = ttPost(it);
        if (p) e.posts.push(p);
        byUser.set(u, e);
      }
      for (const c of batch) {
        const e = byUser.get(c.username.toLowerCase());
        if (!e || (!e.posts.length && !e.profile)) {
          await sql`UPDATE competitors SET status = 'not_found', status_message = 'Apify returned nothing for this TikTok page (private, renamed or removed?)', updated_at = now() WHERE id = ${c.id}`;
          problems.push(`@${c.username}: not found`);
          continue;
        }
        if (e.profile) await saveProfile(c.id, e.profile, 'apify');
        const followers = e.profile?.followers_count ?? c.followers_count;
        // pinned posts are old hits: leave them out so they do not skew the baseline
        const posts = e.posts.filter((p) => !p.raw?.is_pinned).slice(0, n.posts_per_scan);
        stats.posts_saved += await savePosts(c, followers, posts, 'apify');
        stats.profiles_checked++;
      }
    }
    stats.outliers_found = await rescoreNiche(nicheId);
    if (problems.length && stats.profiles_checked === 0) stats.status = 'error';
    else if (problems.length) stats.status = 'partial';
    stats.message = [`Scanned ${stats.profiles_checked} of ${comps.length} TikTok pages, ${stats.outliers_found} outlier posts`, ...problems].join('. ').slice(0, 1000);
    return stats;
  } catch (err: any) {
    stats.status = 'error';
    stats.message = String(err?.message ?? err).slice(0, 500);
    logger.warn({ nicheId, err: stats.message }, 'tiktok competitor scan failed');
    return stats;
  } finally {
    stats.apify_cost_usd = Math.round(stats.apify_cost_usd * 10000) / 10000;
    await finishScanRow(scanId, stats);
    await sql`
      UPDATE competitor_niches SET scan_status = ${stats.status === 'error' ? 'error' : 'done'}, scan_message = ${stats.message || null},
        last_scan_at = now(), updated_at = now() WHERE id = ${nicheId}`;
  }
}

// ---------------------------------------------------------------- YouTube (official YouTube Data API: public channel data, no Apify)

function ytProfile(ch: any): ProfileData {
  const st = ch?.statistics ?? {};
  return {
    ig_user_id: ch?.id ? String(ch.id) : null,
    name: ch?.snippet?.title ?? null,
    biography: ch?.snippet?.description ? String(ch.snippet.description).slice(0, 2000) : null,
    website: null,
    profile_picture_url: bestThumb(ch?.snippet?.thumbnails),
    followers_count: st.hiddenSubscriberCount ? null : intOrNull(st.subscriberCount),
    follows_count: null,
    media_count: intOrNull(st.videoCount),
    is_business: null,
    category: ch?.snippet?.country ?? null,
    is_private: false,
  };
}

/** A competitor's video as a post. Shorts are told apart by length (YouTube's API has no Shorts flag for other channels). */
export function ytPost(v: any): PostData | null {
  if (!v?.id) return null;
  const s = v.snippet ?? {};
  const st = v.statistics ?? {};
  const dur = parseDuration(v.contentDetails?.duration);
  const type = v.liveStreamingDetails ? 'LIVE' : dur != null && dur <= 180 ? 'SHORT' : 'VIDEO';
  const title = String(s.title ?? '');
  const desc = String(s.description ?? '');
  return {
    key: String(v.id),
    shortcode: String(v.id),
    permalink: type === 'SHORT' ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`,
    media_type: 'VIDEO',
    product_type: type,
    caption: desc ? `${title}\n\n${desc.slice(0, 1500)}` : title,
    posted_at: s.publishedAt ?? null,
    like_count: intOrNull(st.likeCount),
    comments_count: intOrNull(st.commentCount),
    view_count: intOrNull(st.viewCount),
    media_url: null,
    thumbnail_url: bestThumb(s.thumbnails),
    raw: { id: v.id, title, duration_s: dur, tags: s.tags ?? [], category_id: s.categoryId ?? null, hashtags: [], mentions: [], default_language: s.defaultAudioLanguage ?? s.defaultLanguage ?? null },
  };
}

async function ytReader(n: NicheRow) {
  const r = await publicReader(n.workspace_id);
  if (!r) throw new HttpError(400, 'YouTube channels are read with the YouTube Data API: connect a YouTube channel (YouTube page) or add an API key in Settings > YouTube app');
  return r;
}

async function runYouTubeDiscovery(n: NicheRow, trigger: string) {
  const nicheId = n.id;
  const scanId = await startScanRow(nicheId, 'discovery', trigger);
  await sql`UPDATE competitor_niches SET discovery_status = 'running', discovery_message = NULL WHERE id = ${nicheId}`;
  const stats = { status: 'done', profiles_checked: 0, competitors_added: 0, official_calls: 0, apify_runs: 0, apify_cost_usd: 0, message: '' as string };
  try {
    const [{ have }] = (await sql`SELECT count(*)::int AS have FROM competitors WHERE niche_id = ${nicheId} AND status <> 'paused'`) as any;
    const needed = n.target_count - have;
    if (needed <= 0) {
      stats.message = `Already tracking ${have} of ${n.target_count} channels`;
      return stats;
    }
    const reader = await ytReader(n);
    const known = new Set((await sql<{ u: string; id: string | null }[]>`SELECT lower(username) AS u, ig_user_id AS id FROM competitors WHERE niche_id = ${nicheId}`).flatMap((r) => [r.u, r.id ?? '']));
    const own = await ownUsernames('youtube');
    const hits = new Map<string, { order: number; hits: number; source: string }>();
    let order = 0;
    const note = (id: string, source: string) => {
      if (!id || known.has(id) || own.has(id)) return;
      const h = hits.get(id);
      if (h) h.hits++;
      else hits.set(id, { order: order++, hits: 1, source });
    };
    // search.list has its own small daily limit (100 calls by default), so each term is one search
    const after = new Date(Date.now() - 180 * 86400_000).toISOString();
    const searches: { q: Record<string, any>; source: string }[] = [
      ...n.keywords.slice(0, 5).map((kw) => ({ q: { q: kw, type: 'channel' }, source: 'yt_search_channel' })),
      ...n.keywords.slice(0, 5).map((kw) => ({ q: { q: kw, type: 'video', order: 'viewCount', publishedAfter: after }, source: 'yt_search_video' })),
      ...n.hashtags.slice(0, 5).map((tag) => ({ q: { q: `#${tag}`, type: 'video', order: 'viewCount', publishedAfter: after }, source: 'yt_hashtag' })),
    ];
    for (const s of searches) {
      if (hits.size >= needed * 6) break;
      try {
        stats.official_calls++;
        const r: any = await reader.run((c) => c.search(s.q));
        for (const it of r.items ?? []) note(String(it.snippet?.channelId ?? it.id?.channelId ?? ''), s.source);
      } catch (err) {
        if (err instanceof YouTubeError && err.isQuota) {
          stats.message = `${explainYouTubeError(err)} Search stopped early.`;
          break;
        }
        throw err;
      }
    }
    const ids = [...hits.entries()].sort((a, b) => b[1].hits - a[1].hits || a[1].order - b[1].order).map(([id]) => id);
    const fits: { id: string; handle: string | null; profile: ProfileData; source: string }[] = [];
    for (let i = 0; i < ids.length && fits.length < needed; i += 50) {
      stats.official_calls++;
      const r: any = await reader.run((c) => c.channels({ id: ids.slice(i, i + 50).join(','), part: 'snippet,statistics' }));
      const byId = new Map<string, any>((r.items ?? []).map((ch: any) => [String(ch.id), ch]));
      for (const id of ids.slice(i, i + 50)) {
        const ch = byId.get(id);
        if (!ch) continue;
        stats.profiles_checked++;
        const prof = ytProfile(ch);
        const f = prof.followers_count;
        if (f == null || f < n.min_followers || (n.max_followers != null && f > n.max_followers)) continue;
        const handle = ch.snippet?.customUrl ? String(ch.snippet.customUrl).replace(/^@/, '').toLowerCase() : null;
        if (handle && (own.has(handle) || known.has(handle))) continue;
        fits.push({ id, handle, profile: prof, source: hits.get(id)!.source });
      }
    }
    for (const c of fits.slice(0, needed)) {
      const [row] = await sql<{ id: string }[]>`
        INSERT INTO competitors (niche_id, username, source, ig_user_id) VALUES (${nicheId}, ${c.handle ?? c.id}, ${c.source}, ${c.id})
        ON CONFLICT (niche_id, lower(username)) DO NOTHING RETURNING id`;
      if (!row) continue;
      await saveProfile(row.id, c.profile, 'official');
      await sql`UPDATE competitors SET last_scanned_at = NULL WHERE id = ${row.id}`;
      stats.competitors_added++;
    }
    const nowHave = have + stats.competitors_added;
    const base = `Found ${stats.competitors_added} new YouTube channels; tracking ${nowHave} of ${n.target_count}`;
    stats.message = [stats.message, nowHave >= n.target_count ? base : `${base}. Try more keywords, a lower minimum subscriber count, or add channels by hand.`].filter(Boolean).join(' ');
    if (stats.competitors_added > 0) await requestScan(nicheId, trigger);
    return stats;
  } catch (err: any) {
    stats.status = 'error';
    stats.message = (err instanceof YouTubeError ? explainYouTubeError(err) : String(err?.message ?? err)).slice(0, 500);
    logger.warn({ nicheId, err: stats.message }, 'youtube competitor discovery failed');
    return stats;
  } finally {
    await finishScanRow(scanId, stats);
    await sql`
      UPDATE competitor_niches SET discovery_status = ${stats.status === 'error' ? 'error' : 'done'}, discovery_message = ${stats.message || null},
        last_discovery_at = now(), updated_at = now() WHERE id = ${nicheId}`;
  }
}

async function runYouTubeScan(n: NicheRow, trigger: string, onlyIds: string[] | null) {
  const nicheId = n.id;
  const scanId = await startScanRow(nicheId, 'scan', trigger);
  await sql`UPDATE competitor_niches SET scan_status = 'running', scan_message = NULL WHERE id = ${nicheId}`;
  const stats = { status: 'done', profiles_checked: 0, posts_saved: 0, outliers_found: 0, official_calls: 0, apify_runs: 0, apify_cost_usd: 0, message: '' };
  const problems: string[] = [];
  try {
    const comps = await sql<(CompetitorRow & { ig_user_id: string | null })[]>`
      SELECT id, niche_id, username, followers_count, status, ig_user_id FROM competitors
      WHERE niche_id = ${nicheId} AND status <> 'paused' AND (${onlyIds}::uuid[] IS NULL OR id = ANY(${onlyIds}::uuid[]))
      ORDER BY last_scanned_at NULLS FIRST, created_at`;
    if (!comps.length) {
      stats.message = 'No channels to scan yet. Add YouTube channels (@handle or link) or run Find competitors.';
      return stats;
    }
    const reader = await ytReader(n);
    // 1) channel ids: known ids, UC... given by hand, or look up the @handle
    const idOf = new Map<string, string>();
    for (const c of comps) {
      const id = c.ig_user_id ?? (/^UC[A-Za-z0-9_-]{22}$/.test(c.username) ? c.username : null);
      if (id) {
        idOf.set(c.id, id);
        continue;
      }
      stats.official_calls++;
      const r: any = await reader.run((cl) => cl.channels({ forHandle: `@${c.username}`, part: 'id' }));
      const found = r.items?.[0]?.id;
      if (!found) {
        await sql`UPDATE competitors SET status = 'not_found', status_message = 'No YouTube channel with this handle', updated_at = now() WHERE id = ${c.id}`;
        problems.push(`@${c.username}: not found`);
        continue;
      }
      idOf.set(c.id, String(found));
      await sql`UPDATE competitors SET ig_user_id = ${String(found)} WHERE id = ${c.id}`;
    }
    // 2) channel details in batches of 50
    const chans = new Map<string, any>();
    const ids = [...new Set(idOf.values())];
    for (let i = 0; i < ids.length; i += 50) {
      stats.official_calls++;
      const r: any = await reader.run((cl) => cl.channels({ id: ids.slice(i, i + 50).join(',') }));
      for (const ch of r.items ?? []) chans.set(String(ch.id), ch);
    }
    // 3) latest uploads of each channel
    for (const c of comps) {
      const id = idOf.get(c.id);
      if (!id) continue;
      const ch = chans.get(id);
      if (!ch) {
        await sql`UPDATE competitors SET status = 'not_found', status_message = 'YouTube did not return this channel (closed or removed?)', updated_at = now() WHERE id = ${c.id}`;
        problems.push(`${c.username}: not found`);
        continue;
      }
      try {
        const profile = ytProfile(ch);
        await saveProfile(c.id, profile, 'official');
        const uploads = ch.contentDetails?.relatedPlaylists?.uploads ?? `UU${id.slice(2)}`;
        const vids: string[] = [];
        let token: string | undefined;
        while (vids.length < n.posts_per_scan) {
          stats.official_calls++;
          const r: any = await reader.run((cl) => cl.playlistItems(uploads, token, Math.min(50, n.posts_per_scan - vids.length)));
          for (const it of r.items ?? []) if (it.contentDetails?.videoId) vids.push(String(it.contentDetails.videoId));
          token = r.nextPageToken;
          if (!token || !(r.items ?? []).length) break;
        }
        const posts: PostData[] = [];
        for (let i = 0; i < vids.length; i += 50) {
          stats.official_calls++;
          const r: any = await reader.run((cl) => cl.videos(vids.slice(i, i + 50), 'snippet,contentDetails,statistics,liveStreamingDetails'));
          for (const v of r.items ?? []) {
            if ((v.snippet?.liveBroadcastContent ?? 'none') !== 'none') continue; // upcoming or live right now
            const p = ytPost(v);
            if (p) posts.push(p);
          }
        }
        stats.posts_saved += await savePosts(c, profile.followers_count ?? c.followers_count, posts, 'official');
        stats.profiles_checked++;
      } catch (err) {
        if (err instanceof YouTubeError && err.isQuota) {
          problems.push(`${explainYouTubeError(err)} The other channels were not scanned.`);
          break;
        }
        problems.push(`${c.username}: ${err instanceof YouTubeError ? explainYouTubeError(err) : (err as Error).message}`);
      }
    }
    stats.outliers_found = await rescoreNiche(nicheId);
    if (problems.length && stats.profiles_checked === 0) stats.status = 'error';
    else if (problems.length) stats.status = 'partial';
    stats.message = [`Scanned ${stats.profiles_checked} of ${comps.length} YouTube channels, ${stats.outliers_found} outlier videos`, ...problems].join('. ').slice(0, 1000);
    return stats;
  } catch (err: any) {
    stats.status = 'error';
    stats.message = (err instanceof YouTubeError ? explainYouTubeError(err) : String(err?.message ?? err)).slice(0, 500);
    logger.warn({ nicheId, err: stats.message }, 'youtube competitor scan failed');
    return stats;
  } finally {
    await finishScanRow(scanId, stats);
    await sql`
      UPDATE competitor_niches SET scan_status = ${stats.status === 'error' ? 'error' : 'done'}, scan_message = ${stats.message || null},
        last_scan_at = now(), updated_at = now() WHERE id = ${nicheId}`;
  }
}
