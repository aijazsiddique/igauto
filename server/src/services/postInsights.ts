/**
 * Instagram post (media) insights: every metric the official API gives per post, rates worked out from them,
 * and a history of snapshots so views per hour and views after 1h / 3h / 24h ... can be shown.
 *
 * What the API does NOT give per post (checked against Meta's Instagram media insights reference, Dec 2026):
 * audience age / gender / country of one post, where its views came from (Reels tab, Explore, feed, profile),
 * and the retention curve. Those are listed in NOT_IN_API with the closest real alternative.
 */
import { sql } from '../db.js';
import { GraphError, type IgClient } from '../graph.js';
import { clientFor, getAccount, handleGraphError, type IgAccountRow } from './accounts.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { HttpError } from '../util/errors.js';
import { accountInWs } from '../context.js';

export type PostKind = 'REELS' | 'FEED' | 'STORY';
type Unit = 'count' | 'ms' | 'percent';

export const POST_METRICS: Record<string, { label: string; unit: Unit; description: string }> = {
  views: { label: 'Views', unit: 'count', description: 'Times the post was played or shown on Instagram (repeat views count).' },
  reach: { label: 'Accounts reached', unit: 'count', description: 'Unique accounts that saw the post (estimated by Instagram).' },
  likes: { label: 'Likes', unit: 'count', description: 'Likes on the post.' },
  comments: { label: 'Comments', unit: 'count', description: 'Comments on the post.' },
  shares: { label: 'Shares', unit: 'count', description: 'Times the post was shared.' },
  saved: { label: 'Saves', unit: 'count', description: 'Times the post was saved.' },
  reposts: { label: 'Reposts', unit: 'count', description: 'Times the post was reposted.' },
  total_interactions: { label: 'Interactions', unit: 'count', description: 'Likes, saves, comments and shares, minus unlikes, unsaves and deleted comments.' },
  ig_reels_avg_watch_time: { label: 'Average watch time', unit: 'ms', description: 'Average time spent playing the reel (milliseconds).' },
  ig_reels_video_view_total_time: { label: 'Total watch time', unit: 'ms', description: 'Total time the reel was played, replays included (milliseconds).' },
  reels_skip_rate: { label: 'Skip rate', unit: 'percent', description: 'Share of views where the viewer skipped in the first 3 seconds.' },
  follows: { label: 'Follows', unit: 'count', description: 'Accounts that started following after seeing this post.' },
  profile_visits: { label: 'Profile visits', unit: 'count', description: 'Profile visits from this post.' },
  profile_activity: { label: 'Profile actions', unit: 'count', description: 'Actions on the profile after engaging with the post (bio link, call, email, directions, text).' },
  replies: { label: 'Replies', unit: 'count', description: 'Replies to the story.' },
  link_clicks: { label: 'Link taps', unit: 'count', description: 'Taps on the story link sticker.' },
  navigation: { label: 'Navigation', unit: 'count', description: 'Story taps forward, back, next story and exits.' },
  crossposted_views: { label: 'Views (Instagram + Facebook)', unit: 'count', description: 'Plays on Instagram and Facebook together (only for reels shared to Facebook).' },
  facebook_views: { label: 'Facebook views', unit: 'count', description: 'Plays on Facebook (only for posts shared to Facebook).' },
  total_views: { label: 'Views incl. ads', unit: 'count', description: 'Views including paid (boosted) views. Unified login only.' },
  total_likes: { label: 'Likes incl. ads', unit: 'count', description: 'Likes including paid. Unified login only.' },
  total_comments: { label: 'Comments incl. ads', unit: 'count', description: 'Comments including paid. Unified login only.' },
};

/** Metrics asked for together in one call, per kind of post */
const CORE: Record<PostKind, string[]> = {
  REELS: ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'reposts', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate'],
  FEED: ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'reposts', 'total_interactions', 'follows', 'profile_visits'],
  STORY: ['views', 'reach', 'shares', 'reposts', 'total_interactions', 'follows', 'profile_visits', 'replies', 'link_clicks'],
};
/** Metrics with a breakdown, asked for one by one */
const BREAKDOWN: Record<PostKind, { metric: string; breakdown: string }[]> = {
  REELS: [],
  FEED: [{ metric: 'profile_activity', breakdown: 'action_type' }],
  STORY: [
    { metric: 'profile_activity', breakdown: 'action_type' },
    { metric: 'navigation', breakdown: 'story_navigation_action_type' },
  ],
};
/**
 * Asked for one by one in the detail view only. Instagram refused follows and profile visits on reels in a live check
 * (Dec 28, 2026: "does not support the follows metric for this media product type"); they are still asked once per
 * server start in case Meta adds them, and the refusal is remembered.
 */
const PROBE: Record<PostKind, string[]> = { REELS: ['follows', 'profile_visits'], FEED: [], STORY: [] };
/** Metrics that only exist for some posts (shared to Facebook) or some logins; asked for one by one in the detail view */
const OPTIONAL: Record<PostKind, string[]> = {
  REELS: ['crossposted_views', 'facebook_views'],
  FEED: ['facebook_views'],
  STORY: ['facebook_views'],
};
const FB_LOGIN_ONLY: Record<PostKind, string[]> = {
  REELS: ['total_views', 'total_likes', 'total_comments'],
  FEED: ['total_views', 'total_likes', 'total_comments'],
  STORY: ['total_views'],
};

export const NOT_IN_API = [
  {
    metric: 'Follows and profile visits from one reel',
    available: false,
    why: 'Instagram gives follows and profile visits for photo/carousel posts and stories, but refuses them for reels ("does not support the follows metric for this media product type").',
    alternative: 'Account-level follows and unfollows and daily follower count in get_account_insights (Instagram needs 100+ followers), and follows per photo/carousel post.',
  },
  {
    metric: 'Audience country, gender and age of one post',
    available: false,
    why: "Instagram's API has no per-post audience breakdown.",
    alternative: 'Account-level audience (followers and engaged accounts by age, gender, country, city) in get_audience_insights and Analytics.',
  },
  {
    metric: 'Where views came from (Reels tab, Explore, feed, profile)',
    available: false,
    why: "Instagram's API does not give view sources for a post or for the account.",
    alternative: 'Account-level views and reach split by content type (reels, posts, stories, ads) and by followers vs non-followers in get_account_insights.',
  },
  {
    metric: 'Retention graph (where people drop off)',
    available: false,
    why: 'Not in the API.',
    alternative: 'Skip rate (first 3 seconds) and average watch time per reel.',
  },
];

export function kindOf(m: { media_product_type?: string | null; product_type?: string | null }): PostKind {
  const t = String(m.media_product_type ?? m.product_type ?? '').toUpperCase();
  if (t === 'REELS') return 'REELS';
  if (t === 'STORY') return 'STORY';
  return 'FEED';
}

// Metrics that Instagram told us it does not support for a kind of post on a login type (learned per process)
const unsupported = new Map<string, string>();
const ukey = (host: string, kind: PostKind, metric: string) => `${host}:${kind}:${metric}`;

function isUnsupportedMetricError(err: unknown) {
  if (!(err instanceof GraphError)) return false;
  if (err.isAuthError || err.isRateLimit) return false;
  const m = err.message.toLowerCase();
  return err.code === 100 && (m.includes('metric') || m.includes('not support') || m.includes('incompatible'));
}

/** Read a number out of one insights entry */
function entryValue(e: any): number | null {
  const v = e?.total_value?.value ?? e?.values?.[0]?.value;
  return typeof v === 'number' ? v : v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null;
}

/** Read a breakdown out of one insights entry: { DIMENSION_VALUE: value } */
export function entryBreakdown(e: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of e?.total_value?.breakdowns ?? []) {
    for (const r of b?.results ?? []) {
      const k = (r?.dimension_values ?? []).join(' / ') || 'total';
      out[k] = (out[k] ?? 0) + Number(r?.value ?? 0);
    }
  }
  return out;
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]!);
      }
    }),
  );
  return out;
}

export interface MetricResult {
  values: Record<string, number | null>;
  breakdowns: Record<string, Record<string, number>>;
  unavailable: Record<string, string>;
}

/** Throw on token and rate-limit errors so callers can stop; everything else becomes "unavailable" */
function rethrowHard(err: unknown) {
  if (err instanceof GraphError && (err.isAuthError || err.isRateLimit)) throw err;
}

/**
 * Ask for many metrics at once; if Instagram refuses the batch (one metric not allowed for this post),
 * ask for each metric alone and remember the ones it does not support.
 */
async function fetchMetrics(client: IgClient, mediaId: string, kind: PostKind, metrics: string[], res: MetricResult, cache = true) {
  const want = metrics.filter((m) => {
    const why = unsupported.get(ukey(client.host, kind, m));
    if (why) res.unavailable[m] = why;
    return !why;
  });
  if (!want.length) return;
  try {
    const r = await client.mediaInsights(mediaId, want.join(','));
    const got = new Set<string>();
    for (const e of r?.data ?? []) {
      res.values[e.name] = entryValue(e);
      got.add(e.name);
    }
    for (const m of want) if (!got.has(m)) res.values[m] = null;
    return;
  } catch (err) {
    rethrowHard(err);
    if (want.length === 1) {
      noteError(client, kind, want[0]!, err, res, cache);
      return;
    }
  }
  await pool(want, 4, async (m) => {
    try {
      const r = await client.mediaInsights(mediaId, m);
      res.values[m] = entryValue((r?.data ?? []).find((e: any) => e.name === m) ?? r?.data?.[0]);
    } catch (err) {
      rethrowHard(err);
      noteError(client, kind, m, err, res, cache);
    }
  });
}

function noteError(client: IgClient, kind: PostKind, metric: string, err: unknown, res: MetricResult, cache: boolean) {
  let msg = (err as Error).message ?? String(err);
  // Instagram answers just "Fatal" for Facebook metrics of posts that were not shared to Facebook
  if ((metric === 'facebook_views' || metric === 'crossposted_views') && /^fatal$/i.test(msg.trim())) msg = 'Not shared to Facebook (Instagram has no Facebook numbers for this post)';
  res.unavailable[metric] = msg;
  if (cache && isUnsupportedMetricError(err)) unsupported.set(ukey(client.host, kind, metric), `Instagram does not give ${metric} for this kind of post: ${msg}`);
}

async function fetchBreakdown(client: IgClient, mediaId: string, kind: PostKind, metric: string, breakdown: string, res: MetricResult) {
  const why = unsupported.get(ukey(client.host, kind, metric));
  if (why) {
    res.unavailable[metric] = why;
    return;
  }
  try {
    const r = await client.mediaInsights(mediaId, metric, { breakdown });
    const e = (r?.data ?? []).find((x: any) => x.name === metric) ?? r?.data?.[0];
    res.values[metric] = entryValue(e);
    const b = entryBreakdown(e);
    if (Object.keys(b).length) res.breakdowns[metric] = b;
  } catch (err) {
    rethrowHard(err);
    noteError(client, kind, metric, err, res, true);
  }
}

/** Everything Instagram gives for one post. `full` adds the Facebook cross-post and paid metrics (more calls). */
export async function fetchPostMetrics(client: IgClient, mediaId: string, kind: PostKind, full = true): Promise<MetricResult> {
  const res: MetricResult = { values: {}, breakdowns: {}, unavailable: {} };
  await fetchMetrics(client, mediaId, kind, CORE[kind], res);
  for (const b of BREAKDOWN[kind]) await fetchBreakdown(client, mediaId, kind, b.metric, b.breakdown, res);
  if (full) {
    const extra = [...PROBE[kind], ...OPTIONAL[kind], ...(client.host === 'facebook' ? FB_LOGIN_ONLY[kind] : [])];
    await pool(extra, 3, async (m) => {
      const one: MetricResult = { values: {}, breakdowns: {}, unavailable: {} };
      // Facebook views fail for posts not shared to Facebook, so these are not remembered as unsupported
      await fetchMetrics(client, mediaId, kind, [m], one, !OPTIONAL[kind].includes(m));
      Object.assign(res.values, one.values);
      for (const [k, v] of Object.entries(one.unavailable)) res.unavailable[k] = v;
    });
  }
  return res;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const pct = (a: number | null | undefined, b: number | null | undefined) => (a != null && b ? round((a / b) * 100, 2) : null);

/** Rates worked out from the metrics (percent unless named otherwise). Only from real numbers; null when a part is missing. */
export function derive(values: Record<string, number | null>, postedAt?: string | Date | null) {
  const v = values;
  const base = v.views ?? null;
  const ageH = postedAt ? (Date.now() - new Date(postedAt).getTime()) / 3600_000 : null;
  return {
    avg_watch_time_seconds: v.ig_reels_avg_watch_time != null ? round(v.ig_reels_avg_watch_time / 1000, 2) : null,
    total_watch_time_hours: v.ig_reels_video_view_total_time != null ? round(v.ig_reels_video_view_total_time / 3600_000, 2) : null,
    skip_rate_percent: v.reels_skip_rate != null ? round(v.reels_skip_rate, 2) : null,
    hold_rate_percent: v.reels_skip_rate != null ? round(100 - v.reels_skip_rate, 2) : null,
    like_rate_percent: pct(v.likes, base),
    comment_rate_percent: pct(v.comments, base),
    share_rate_percent: pct(v.shares, base),
    save_rate_percent: pct(v.saved, base),
    repost_rate_percent: pct(v.reposts, base),
    interaction_rate_percent: pct(v.total_interactions, base),
    engagement_rate_by_reach_percent: pct(v.total_interactions, v.reach),
    like_rate_by_reach_percent: pct(v.likes, v.reach),
    share_rate_by_reach_percent: pct(v.shares, v.reach),
    follows_per_1000_views: v.follows != null && base ? round((v.follows / base) * 1000, 2) : null,
    follow_rate_by_reach_percent: pct(v.follows, v.reach),
    profile_visit_rate_percent: pct(v.profile_visits, base),
    views_per_account_reached: base != null && v.reach ? round(base / v.reach, 2) : null,
    hours_since_posted: ageH != null ? round(ageH, 1) : null,
    avg_views_per_hour_since_posted: base != null && ageH && ageH > 0 ? round(base / ageH, 1) : null,
  };
}

// ---------------------------------------------------------------- one post

export async function mediaInsights(accountId: string, mediaId: string, opts: { timeline?: boolean } = {}) {
  const a = await getAccount(accountId);
  const client = clientFor(a);
  let media: any;
  try {
    media = await client.getMedia(mediaId);
  } catch (err) {
    await handleGraphError(a, err);
    if (err instanceof GraphError && !err.isAuthError) throw new HttpError(400, `Instagram could not read this post: ${err.message}`);
    throw err;
  }
  const kind = kindOf(media);
  let res: MetricResult;
  try {
    res = await fetchPostMetrics(client, mediaId, kind, true);
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
  // keep the history going for this post if it is recent
  await trackMedia(a, media).catch(() => {});
  if (Object.keys(res.values).some((k) => res.values[k] != null)) {
    await saveSnapshot(a.id, media, res).catch((err) => logger.warn({ err: String(err) }, 'post insight snapshot failed'));
  }
  const out: any = {
    media: mediaSummary(media),
    kind,
    metrics: res.values,
    breakdowns: res.breakdowns,
    derived: derive(res.values, media.timestamp),
    unavailable: res.unavailable,
    units: { ig_reels_avg_watch_time: 'milliseconds', ig_reels_video_view_total_time: 'milliseconds', reels_skip_rate: 'percent' },
    not_in_api: NOT_IN_API,
    note: 'Instagram can take up to 48 hours to finish counting. Organic only, except total_* (incl. ads, Unified login).',
  };
  if (opts.timeline !== false) out.timeline = await postTimeline(a.id, mediaId, media.timestamp);
  return out;
}

function mediaSummary(m: any) {
  return {
    id: m.id,
    caption: m.caption ?? null,
    media_type: m.media_type ?? null,
    media_product_type: m.media_product_type ?? null,
    permalink: m.permalink ?? null,
    thumbnail_url: m.thumbnail_url ?? m.media_url ?? null,
    timestamp: m.timestamp ?? null,
    like_count: m.like_count ?? null,
    comments_count: m.comments_count ?? null,
  };
}

// ---------------------------------------------------------------- many posts

const listCache = new Map<string, { at: number; data: any }>();

/** Recent posts with their main metrics and rates, for comparing reels. */
export async function listPostInsights(accountId: string, opts: { limit?: number; type?: 'all' | 'reels' | 'feed'; refresh?: boolean } = {}) {
  const a = await getAccount(accountId);
  const limit = Math.min(Math.max(opts.limit ?? 12, 1), 50);
  const type = opts.type ?? 'all';
  const key = `${a.id}:${limit}:${type}`;
  const hit = listCache.get(key);
  if (!opts.refresh && hit && Date.now() - hit.at < 5 * 60_000) return hit.data;
  const client = clientFor(a);
  let media: any[] = [];
  try {
    const page = await client.listMedia(type === 'all' ? limit : Math.min(limit * 2, 100));
    media = (page?.data ?? []).filter((m: any) => (type === 'reels' ? kindOf(m) === 'REELS' : type === 'feed' ? kindOf(m) === 'FEED' : true)).slice(0, limit);
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
  const rows = await pool(media, 4, async (m) => {
    const kind = kindOf(m);
    try {
      const res = await fetchPostMetrics(client, m.id, kind, false);
      await trackMedia(a, m).catch(() => {});
      return { ...mediaSummary(m), kind, metrics: res.values, derived: derive(res.values, m.timestamp), unavailable: res.unavailable };
    } catch (err) {
      if (err instanceof GraphError && err.isAuthError) await handleGraphError(a, err);
      return { ...mediaSummary(m), kind, metrics: {}, derived: derive({}, m.timestamp), error: (err as Error).message };
    }
  });
  const data = { account: { id: a.id, username: a.username }, posts: rows, not_in_api: NOT_IN_API };
  listCache.set(key, { at: Date.now(), data });
  return data;
}

// ---------------------------------------------------------------- history

const BUCKETS = [1, 2, 3, 6, 12, 24, 48, 72, 168, 336, 720];

function nextSnapshotAt(postedAt: Date, now = new Date()): Date | null {
  const age = (now.getTime() - postedAt.getTime()) / 3600_000;
  if (age < 48) return new Date(now.getTime() + 3600_000);
  if (age < 168) return new Date(now.getTime() + 6 * 3600_000);
  if (age < 720) return new Date(now.getTime() + 24 * 3600_000);
  return null;
}

/** Start (or keep) the snapshot history of a recent post. Stories and posts older than 30 days are not tracked. */
export async function trackMedia(a: IgAccountRow, m: any) {
  if (!m?.id || !m.timestamp) return;
  const kind = kindOf(m);
  if (kind === 'STORY') return;
  const posted = new Date(m.timestamp);
  if (Date.now() - posted.getTime() > 30 * 86400_000) return;
  await sql`
    INSERT INTO tracked_media (account_id, media_id, media_type, product_type, posted_at, permalink, caption, thumbnail_url, next_snapshot_at)
    VALUES (${a.id}, ${m.id}, ${m.media_type ?? null}, ${m.media_product_type ?? null}, ${posted}, ${m.permalink ?? null},
      ${(m.caption ?? '').slice(0, 500)}, ${m.thumbnail_url ?? m.media_url ?? null}, now())
    ON CONFLICT (account_id, media_id) DO UPDATE SET
      caption = EXCLUDED.caption, thumbnail_url = COALESCE(EXCLUDED.thumbnail_url, tracked_media.thumbnail_url),
      permalink = COALESCE(EXCLUDED.permalink, tracked_media.permalink)`;
}

async function saveSnapshot(accountId: string, m: any, res: MetricResult) {
  const v = res.values;
  const posted = m.timestamp ? new Date(m.timestamp) : null;
  const age = posted ? (Date.now() - posted.getTime()) / 3600_000 : null;
  const n = (x: number | null | undefined) => (x == null ? null : x);
  await sql`
    INSERT INTO media_insight_snapshots (account_id, media_id, age_hours, views, reach, likes, comments, shares, saved,
      total_interactions, follows, avg_watch_time_ms, skip_rate, metrics)
    VALUES (${accountId}, ${m.id}, ${age == null ? null : round(age, 3)}, ${n(v.views)}, ${n(v.reach)}, ${n(v.likes)}, ${n(v.comments)},
      ${n(v.shares)}, ${n(v.saved)}, ${n(v.total_interactions)}, ${n(v.follows)}, ${n(v.ig_reels_avg_watch_time)}, ${n(v.reels_skip_rate)},
      ${sql.json(v as any)})`;
  if (posted) {
    await sql`UPDATE tracked_media SET last_snapshot_at = now(), snapshot_count = snapshot_count + 1, last_error = NULL,
      next_snapshot_at = GREATEST(next_snapshot_at, ${nextSnapshotAt(posted)})
      WHERE account_id = ${accountId} AND media_id = ${m.id}`;
  }
}

/** Views over time for one post, from igauto's snapshots. */
export async function postTimeline(accountId: string, mediaId: string, postedAt?: string | null) {
  const [tm] = await sql`SELECT * FROM tracked_media WHERE account_id = ${accountId} AND media_id = ${mediaId}`;
  const posted = postedAt ? new Date(postedAt) : tm?.posted_at ? new Date(tm.posted_at) : null;
  const snaps = await sql<any[]>`
    SELECT captured_at, age_hours, views, reach, likes, comments, shares, saved, total_interactions, follows, avg_watch_time_ms, skip_rate
    FROM media_insight_snapshots WHERE account_id = ${accountId} AND media_id = ${mediaId} ORDER BY captured_at`;
  const num = (x: any) => (x == null ? null : Number(x));
  const points = snaps.map((s, i) => {
    const age = s.age_hours != null ? Number(s.age_hours) : posted ? (new Date(s.captured_at).getTime() - posted.getTime()) / 3600_000 : null;
    const prev = snaps[i - 1];
    const prevAge = prev ? (prev.age_hours != null ? Number(prev.age_hours) : null) : null;
    const gained = prev && s.views != null && prev.views != null ? Number(s.views) - Number(prev.views) : null;
    const hours = age != null && prevAge != null ? age - prevAge : null;
    return {
      captured_at: new Date(s.captured_at).toISOString(),
      age_hours: age == null ? null : round(age, 2),
      views: num(s.views),
      reach: num(s.reach),
      likes: num(s.likes),
      comments: num(s.comments),
      shares: num(s.shares),
      saved: num(s.saved),
      total_interactions: num(s.total_interactions),
      follows: num(s.follows),
      avg_watch_time_seconds: s.avg_watch_time_ms == null ? null : round(Number(s.avg_watch_time_ms) / 1000, 2),
      skip_rate_percent: num(s.skip_rate),
      views_gained: gained,
      views_per_hour: gained != null && hours && hours > 0.05 ? round(gained / hours, 1) : null,
    };
  });
  const ageNow = posted ? (Date.now() - posted.getTime()) / 3600_000 : null;
  const first = points.find((p) => p.age_hours != null && p.views != null);
  const buckets = BUCKETS.map((h) => {
    const tol = Math.max(0.5, h * 0.15);
    let best: (typeof points)[number] | null = null;
    for (const p of points) {
      if (p.age_hours == null || p.views == null) continue;
      if (Math.abs(p.age_hours - h) <= tol && (!best || Math.abs(p.age_hours - h) < Math.abs(best.age_hours! - h))) best = p;
    }
    if (best) return { hours: h, views: best.views, reach: best.reach, likes: best.likes, shares: best.shares, measured_at_hours: best.age_hours };
    const reason = ageNow != null && ageNow < h ? 'not reached yet' : first && first.age_hours! > h ? 'tracking started later' : 'no snapshot near this time';
    return { hours: h, views: null, reason };
  });
  return {
    tracking: tm
      ? { since: tm.tracking_since, last_snapshot_at: tm.last_snapshot_at, next_snapshot_at: tm.next_snapshot_at, snapshots: tm.snapshot_count, last_error: tm.last_error }
      : null,
    schedule: 'Hourly for the first 48 hours, every 6 hours until day 7, daily until day 30.',
    points,
    buckets,
  };
}

// ---------------------------------------------------------------- background job

export async function setPostTracking(accountId: string, enabled: boolean) {
  const a = await getAccount(accountId);
  await sql`UPDATE ig_accounts SET post_tracking = ${enabled}, updated_at = now() WHERE id = ${a.id}`;
  return { account_id: a.id, post_tracking: enabled };
}

export async function trackingStatus(accountId: string) {
  const a = await getAccount(accountId);
  const [r] = await sql`
    SELECT count(*)::int AS posts, count(*) FILTER (WHERE next_snapshot_at IS NOT NULL)::int AS active,
      (SELECT count(*)::int FROM media_insight_snapshots s WHERE s.account_id = ${a.id}) AS snapshots
    FROM tracked_media WHERE account_id = ${a.id}`;
  return { account_id: a.id, post_tracking: (a as any).post_tracking !== false, ...r };
}

export async function tick(maxSnapshots = 80) {
  // 1) find new posts (one call per account every 15 minutes)
  const accs = await sql<IgAccountRow[]>`
    SELECT * FROM ig_accounts WHERE status = 'active' AND post_tracking
      AND (media_checked_at IS NULL OR media_checked_at < now() - interval '15 minutes')`;
  const skip = new Set<string>();
  for (const a of accs) {
    try {
      const page = await clientFor(a).listMedia(25);
      for (const m of page?.data ?? []) await trackMedia(a, m);
      await sql`UPDATE ig_accounts SET media_checked_at = now() WHERE id = ${a.id}`;
    } catch (err) {
      await handleGraphError(a, err);
      skip.add(a.id);
      logger.warn({ account: a.username, err: (err as Error).message }, 'post insights: could not list media');
    }
  }
  // 2) take the snapshots that are due
  const due = await sql<any[]>`
    SELECT tm.*, to_jsonb(a.*) AS account FROM tracked_media tm JOIN ig_accounts a ON a.id = tm.account_id
    WHERE tm.next_snapshot_at <= now() AND a.status = 'active' AND a.post_tracking
    ORDER BY tm.next_snapshot_at LIMIT ${maxSnapshots}`;
  let taken = 0;
  for (const row of due) {
    const a = row.account as IgAccountRow;
    if (skip.has(a.id)) continue;
    const m = { id: row.media_id, media_type: row.media_type, media_product_type: row.product_type, timestamp: row.posted_at };
    try {
      const res = await fetchPostMetrics(clientFor(a), row.media_id, kindOf(m), false);
      await saveSnapshot(a.id, m, res);
      taken++;
    } catch (err) {
      if (err instanceof GraphError && (err.isAuthError || err.isRateLimit)) {
        await handleGraphError(a, err);
        skip.add(a.id);
      }
      const gone = err instanceof GraphError && err.code === 100 && /does not exist|nonexisting|cannot be loaded/i.test(err.message);
      await sql`UPDATE tracked_media SET last_error = ${(err as Error).message.slice(0, 500)},
        next_snapshot_at = ${gone ? null : new Date(Date.now() + 3600_000)}
        WHERE account_id = ${a.id} AND media_id = ${row.media_id}`;
    }
  }
  return { accounts: accs.length, due: due.length, taken };
}

registerJob('post_insights.tick', async () => {
  try {
    await tick();
  } finally {
    await enqueue('post_insights.tick', {}, { delayMs: 10 * 60_000, dedupeKey: 'post_insights.tick' });
  }
});

/** Posts igauto keeps a history for (for the app's list) */
export async function listTracked(accountId: string) {
  const a = await getAccount(accountId);
  return sql`
    SELECT tm.media_id, tm.product_type, tm.posted_at, tm.permalink, tm.caption, tm.thumbnail_url, tm.snapshot_count, tm.last_snapshot_at,
      tm.next_snapshot_at, tm.last_error
    FROM tracked_media tm WHERE tm.account_id = ${a.id} AND ${accountInWs('tm.account_id')}
    ORDER BY tm.posted_at DESC LIMIT 100`;
}
