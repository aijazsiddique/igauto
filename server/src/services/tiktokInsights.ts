import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { DAILY_FIELDS, TikTokError, VIDEO_ADVANCED_FIELDS, VIDEO_BASIC_FIELDS, VIDEO_INSIGHT_FIELDS, explainTikTokError } from '../tiktokApi.js';
import { TikTokAccountRow, getTikTokAccount, syncProfile, withTikTok } from './tiktok.js';

/**
 * TikTok insights: daily account metrics (/business/get/, up to 60 days back) and per-post metrics (/business/video/list/).
 * TikTok's numbers are 24-48 hours behind and posts stop updating 365 days after posting.
 */

const num = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const int = (v: unknown) => (num(v) === null ? null : Math.round(Number(v)));
const day = (d: Date) => d.toISOString().slice(0, 10);

export async function syncDaily(a: TikTokAccountRow, days = 30) {
  const end = new Date(Date.now() - 86400_000);
  const start = new Date(end.getTime() - (Math.min(Math.max(days, 1), 60) - 1) * 86400_000);
  const d: any = await withTikTok(a, (c) => c.account(DAILY_FIELDS, { start_date: day(start), end_date: day(end) }));
  let saved = 0;
  for (const m of d.metrics ?? []) {
    if (!m?.date) continue;
    await sql`
      INSERT INTO tiktok_daily_metrics (account_id, date, video_views, unique_video_views, profile_views, likes, comments, shares,
        followers_count, new_followers, lost_followers, engaged_audience, bio_link_clicks, data)
      VALUES (${a.id}, ${m.date}, ${int(m.video_views)}, ${int(m.unique_video_views)}, ${int(m.profile_views)}, ${int(m.likes)}, ${int(m.comments)},
        ${int(m.shares)}, ${int(m.daily_total_followers ?? m.followers_count)}, ${int(m.daily_new_followers)}, ${int(m.daily_lost_followers)},
        ${int(m.engaged_audience)}, ${int(m.bio_link_clicks)}, ${sql.json(m)})
      ON CONFLICT (account_id, date) DO UPDATE SET video_views = EXCLUDED.video_views, unique_video_views = EXCLUDED.unique_video_views,
        profile_views = EXCLUDED.profile_views, likes = EXCLUDED.likes, comments = EXCLUDED.comments, shares = EXCLUDED.shares,
        followers_count = EXCLUDED.followers_count, new_followers = EXCLUDED.new_followers, lost_followers = EXCLUDED.lost_followers,
        engaged_audience = EXCLUDED.engaged_audience, bio_link_clicks = EXCLUDED.bio_link_clicks, data = EXCLUDED.data, updated_at = now()`;
    saved++;
  }
  await sql`UPDATE tiktok_accounts SET insights_synced_at = now() WHERE id = ${a.id}`;
  return saved;
}

/** Snapshot spacing by post age: every 6h for 7 days, then daily up to 30 days (TikTok data is 24-48h behind anyway) */
function snapshotDue(created: Date | null, last: Date | null) {
  if (!created) return !last;
  const age = Date.now() - created.getTime();
  if (age > 30 * 86400_000) return false;
  if (!last) return true;
  const gap = age < 7 * 86400_000 ? 6 * 3600_000 : 24 * 3600_000;
  return Date.now() - last.getTime() >= gap - 5 * 60_000;
}

export async function syncVideos(a: TikTokAccountRow, opts: { pages?: number; videoIds?: string[] } = {}) {
  const wantInsights = !a.scopes.length || a.scopes.includes('video.insights');
  let fields = [...VIDEO_BASIC_FIELDS, ...(wantInsights ? VIDEO_INSIGHT_FIELDS : []), ...(a.has_advanced_access ? VIDEO_ADVANCED_FIELDS : [])];
  let cursor: string | number | undefined;
  let count = 0;
  for (let page = 0; page < (opts.pages ?? 3); page++) {
    let d: any;
    try {
      d = await withTikTok(a, (c) => c.videoList({ fields, cursor, max_count: 20, video_ids: opts.videoIds }));
    } catch (err) {
      // fall back to the basic fields when the insight fields are refused
      if (err instanceof TikTokError && err.isScopeError && fields.length > VIDEO_BASIC_FIELDS.length) {
        fields = [...VIDEO_BASIC_FIELDS];
        page--;
        continue;
      }
      throw err;
    }
    for (const v of d.videos ?? []) {
      await saveVideo(a, v);
      count++;
    }
    if (!d.has_more || opts.videoIds) break;
    cursor = d.cursor;
  }
  await sql`UPDATE tiktok_accounts SET videos_synced_at = now() WHERE id = ${a.id}`;
  return count;
}

async function saveVideo(a: TikTokAccountRow, v: any) {
  if (!v?.item_id) return;
  const created = v.create_time ? new Date(Number(v.create_time) * (Number(v.create_time) > 1e12 ? 1 : 1000)) : null;
  const insights = {
    video_view_retention: v.video_view_retention ?? null,
    impression_sources: v.impression_sources ?? null,
    audience_genders: v.audience_genders ?? null,
    audience_countries: v.audience_countries ?? null,
    audience_cities: v.audience_cities ?? null,
    audience_types: v.audience_types ?? null,
    engagement_likes: v.engagement_likes ?? null,
    website_clicks: v.website_clicks ?? null,
    phone_number_clicks: v.phone_number_clicks ?? null,
    lead_submissions: v.lead_submissions ?? null,
    app_download_clicks: v.app_download_clicks ?? null,
    email_clicks: v.email_clicks ?? null,
    address_clicks: v.address_clicks ?? null,
  };
  const hasInsights = Object.values(insights).some((x) => x !== null);
  const [row] = await sql<{ id: string; create_time: Date | null }[]>`
    INSERT INTO tiktok_videos (account_id, item_id, media_type, caption, create_time, thumbnail_url, share_url, embed_url, duration, is_ai_generated,
      video_views, reach, likes, comments, shares, favorites, total_time_watched, average_time_watched, full_video_watched_rate, new_followers,
      profile_views, insights)
    VALUES (${a.id}, ${String(v.item_id)}, ${v.media_type ?? null}, ${v.caption ?? null}, ${created}, ${v.thumbnail_url ?? null}, ${v.share_url ?? null},
      ${v.embed_url ?? null}, ${num(v.video_duration)}, ${v.is_ai_generated ?? null}, ${int(v.video_views)}, ${int(v.reach)}, ${int(v.likes)},
      ${int(v.comments)}, ${int(v.shares)}, ${int(v.favorites)}, ${num(v.total_time_watched)}, ${num(v.average_time_watched)},
      ${num(v.full_video_watched_rate)}, ${int(v.new_followers)}, ${int(v.profile_views)}, ${hasInsights ? sql.json(insights) : null})
    ON CONFLICT (account_id, item_id) DO UPDATE SET media_type = EXCLUDED.media_type, caption = EXCLUDED.caption,
      create_time = COALESCE(EXCLUDED.create_time, tiktok_videos.create_time), thumbnail_url = EXCLUDED.thumbnail_url,
      share_url = COALESCE(EXCLUDED.share_url, tiktok_videos.share_url), embed_url = COALESCE(EXCLUDED.embed_url, tiktok_videos.embed_url),
      duration = COALESCE(EXCLUDED.duration, tiktok_videos.duration), is_ai_generated = EXCLUDED.is_ai_generated,
      video_views = COALESCE(EXCLUDED.video_views, tiktok_videos.video_views), reach = COALESCE(EXCLUDED.reach, tiktok_videos.reach),
      likes = COALESCE(EXCLUDED.likes, tiktok_videos.likes), comments = COALESCE(EXCLUDED.comments, tiktok_videos.comments),
      shares = COALESCE(EXCLUDED.shares, tiktok_videos.shares), favorites = COALESCE(EXCLUDED.favorites, tiktok_videos.favorites),
      total_time_watched = COALESCE(EXCLUDED.total_time_watched, tiktok_videos.total_time_watched),
      average_time_watched = COALESCE(EXCLUDED.average_time_watched, tiktok_videos.average_time_watched),
      full_video_watched_rate = COALESCE(EXCLUDED.full_video_watched_rate, tiktok_videos.full_video_watched_rate),
      new_followers = COALESCE(EXCLUDED.new_followers, tiktok_videos.new_followers), profile_views = COALESCE(EXCLUDED.profile_views, tiktok_videos.profile_views),
      insights = COALESCE(EXCLUDED.insights, tiktok_videos.insights),
      synced_at = now()
    RETURNING id, create_time`;
  if (!a.post_tracking || !row) return;
  const [last] = await sql<{ taken_at: Date; video_views: string | null }[]>`SELECT taken_at, video_views FROM tiktok_video_snapshots WHERE video_id = ${row.id} ORDER BY taken_at DESC LIMIT 1`;
  if (snapshotDue(row.create_time, last?.taken_at ?? null)) {
    await sql`
      INSERT INTO tiktok_video_snapshots (video_id, video_views, reach, likes, comments, shares, favorites)
      VALUES (${row.id}, ${int(v.video_views)}, ${int(v.reach)}, ${int(v.likes)}, ${int(v.comments)}, ${int(v.shares)}, ${int(v.favorites)})`;
  }
}

/** Every hour: refresh videos (every 3h per account) and daily metrics + profile (every 12h per account) */
export async function insightsTick() {
  const accs = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE status = 'active'`;
  for (const a of accs) {
    try {
      if (!a.videos_synced_at || Date.now() - new Date(a.videos_synced_at).getTime() > 3 * 3600_000 - 5 * 60_000) await syncVideos(a, { pages: 3 });
      if (!a.insights_synced_at || Date.now() - new Date(a.insights_synced_at).getTime() > 12 * 3600_000) {
        await syncProfile(a);
        await syncDaily(a, 30);
      }
    } catch (err: any) {
      logger.warn({ tiktokAccountId: a.id, err: err.message }, 'tiktok insights sync failed');
    }
  }
}

registerJob('tiktok.insights.tick', async () => {
  try {
    await insightsTick();
  } finally {
    await enqueue('tiktok.insights.tick', {}, { delayMs: 3600_000, dedupeKey: 'tiktok.insights.tick' });
  }
});

/** After connecting: first full read */
registerJob('tiktok.insights.sync', async ({ accountId }) => {
  const [a] = await sql<TikTokAccountRow[]>`SELECT * FROM tiktok_accounts WHERE id = ${accountId}`;
  if (!a || a.status !== 'active') return;
  await syncVideos(a, { pages: 5 }).catch((err) => logger.warn({ err: err.message }, 'tiktok first video sync failed'));
  await syncDaily(a, 60).catch((err) => logger.warn({ err: err.message }, 'tiktok first daily sync failed'));
});

async function refreshNow(a: TikTokAccountRow, what: 'videos' | 'daily') {
  const last = what === 'videos' ? a.videos_synced_at : a.insights_synced_at;
  if (last && Date.now() - new Date(last).getTime() < 10 * 60_000) return; // 10-minute guard (rate limit 40/min)
  try {
    if (what === 'videos') await syncVideos(a, { pages: 3 });
    else {
      await syncProfile(a);
      await syncDaily(a, 60);
    }
  } catch (err) {
    if (err instanceof TikTokError) throw new HttpError(400, explainTikTokError(err));
    throw err;
  }
}

const sum = (rows: any[], k: string) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);

export async function accountInsights(id: string, opts: { days?: number; refresh?: boolean } = {}) {
  let a = await getTikTokAccount(id);
  if (opts.refresh) {
    await refreshNow(a, 'daily');
    a = await getTikTokAccount(id);
  }
  const days = Math.min(Math.max(opts.days ?? 28, 1), 60);
  const rows = await sql`
    SELECT date::text AS date, video_views, unique_video_views, profile_views, likes, comments, shares, followers_count, new_followers,
      lost_followers, engaged_audience, bio_link_clicks, data->'audience_activity' AS audience_activity
    FROM tiktok_daily_metrics WHERE account_id = ${a.id} AND date >= (current_date - ${days}::int) ORDER BY date`;
  const first = rows.find((r: any) => r.followers_count != null);
  const last = [...rows].reverse().find((r: any) => r.followers_count != null);
  // busiest hours over the period (TikTok gives follower activity by hour per day)
  const hours = new Array(24).fill(0);
  for (const r of rows as any[]) for (const h of r.audience_activity ?? []) if (h?.hour != null) hours[Number(h.hour) % 24] += Number(h.count) || 0;
  const busiest = hours.map((count, hour) => ({ hour, count })).filter((h) => h.count > 0).sort((x, y) => y.count - x.count).slice(0, 5);
  return {
    account: a.username,
    followers: a.followers_count,
    following: a.following_count,
    total_likes: a.total_likes,
    videos: a.videos_count,
    period_days: days,
    data_delay: 'TikTok reports these numbers 24-48 hours late',
    totals: {
      video_views: sum(rows, 'video_views'),
      unique_video_views: sum(rows, 'unique_video_views'),
      profile_views: sum(rows, 'profile_views'),
      likes: sum(rows, 'likes'),
      comments: sum(rows, 'comments'),
      shares: sum(rows, 'shares'),
      new_followers: sum(rows, 'new_followers'),
      lost_followers: sum(rows, 'lost_followers'),
      net_followers: first && last ? Number(last.followers_count) - Number(first.followers_count) : null,
      bio_link_clicks: sum(rows, 'bio_link_clicks'),
    },
    busiest_hours_utc: busiest,
    audience: a.audience ?? null,
    audience_note: a.audience ? undefined : 'TikTok gives audience age, gender, country and city only for accounts with 100+ followers',
    daily: rows.map((r: any) => ({ ...r, audience_activity: undefined })),
    synced_at: a.insights_synced_at,
  };
}

function rates(v: any) {
  const views = Number(v.video_views) || 0;
  const per = (k: string) => (views > 0 && v[k] != null ? Math.round((Number(v[k]) / views) * 10000) / 100 : null);
  const ageH = v.create_time ? Math.max(1, (Date.now() - new Date(v.create_time).getTime()) / 3600_000) : null;
  return {
    like_rate_pct: per('likes'),
    comment_rate_pct: per('comments'),
    share_rate_pct: per('shares'),
    save_rate_pct: per('favorites'),
    engagement_rate_pct: views > 0 ? Math.round((((Number(v.likes) || 0) + (Number(v.comments) || 0) + (Number(v.shares) || 0) + (Number(v.favorites) || 0)) / views) * 10000) / 100 : null,
    follows_per_1000_views: views > 0 && v.new_followers != null ? Math.round((Number(v.new_followers) / views) * 100000) / 100 : null,
    avg_views_per_hour: ageH ? Math.round(views / ageH) : null,
    full_watch_rate_pct: v.full_video_watched_rate != null ? Math.round(Number(v.full_video_watched_rate) * (Number(v.full_video_watched_rate) <= 1 ? 10000 : 100)) / 100 : null,
    avg_watch_share_pct: v.average_time_watched != null && Number(v.duration) > 0 ? Math.round((Number(v.average_time_watched) / Number(v.duration)) * 10000) / 100 : null,
  };
}

function presentVideo(v: any) {
  const { insights, ...rest } = v;
  return { ...rest, ...rates(v), url: v.share_url };
}

export async function listVideoInsights(id: string, opts: { limit?: number; sort?: string; refresh?: boolean } = {}) {
  const a = await getTikTokAccount(id);
  if (opts.refresh) await refreshNow(a, 'videos');
  const order: Record<string, string> = { recent: 'create_time DESC NULLS LAST', views: 'video_views DESC NULLS LAST', likes: 'likes DESC NULLS LAST', shares: 'shares DESC NULLS LAST', watch: 'average_time_watched DESC NULLS LAST' };
  const sort = order[opts.sort ?? 'recent'] ?? order.recent!;
  const rows = await sql.unsafe(
    `SELECT id, item_id, media_type, caption, create_time, thumbnail_url, share_url, duration, is_ai_generated, video_views, reach, likes, comments, shares,
       favorites, total_time_watched, average_time_watched, full_video_watched_rate, new_followers, profile_views, synced_at
     FROM tiktok_videos WHERE account_id = $1 ORDER BY ${sort} LIMIT $2`,
    [a.id, Math.min(Math.max(opts.limit ?? 30, 1), 100)],
  );
  return { account: a.username, synced_at: a.videos_synced_at, data_delay: 'TikTok reports these numbers 24-48 hours late', videos: rows.map(presentVideo) };
}

export async function videoInsights(id: string, itemId: string, opts: { refresh?: boolean } = {}) {
  const a = await getTikTokAccount(id);
  if (opts.refresh) {
    try {
      await syncVideos(a, { videoIds: [itemId] });
    } catch (err) {
      if (err instanceof TikTokError) throw new HttpError(400, explainTikTokError(err));
      throw err;
    }
  }
  const [v] = await sql`SELECT * FROM tiktok_videos WHERE account_id = ${a.id} AND item_id = ${itemId}`;
  if (!v) throw new HttpError(404, 'igauto has no data for this TikTok post yet. Use refresh=true, or wait for the next sync.');
  const snaps = await sql`SELECT taken_at, video_views, reach, likes, comments, shares, favorites FROM tiktok_video_snapshots WHERE video_id = ${v.id} ORDER BY taken_at`;
  let prev: any = null;
  const timeline = snaps.map((s: any) => {
    const hours = prev ? (new Date(s.taken_at).getTime() - new Date(prev.taken_at).getTime()) / 3600_000 : null;
    const gained = prev && s.video_views != null && prev.video_views != null ? Number(s.video_views) - Number(prev.video_views) : null;
    const out = { ...s, views_gained: gained, views_per_hour: gained != null && hours ? Math.round(gained / hours) : null };
    prev = s;
    return out;
  });
  return {
    ...presentVideo(v),
    retention: v.insights?.video_view_retention ?? null,
    impression_sources: v.insights?.impression_sources ?? null,
    audience: { genders: v.insights?.audience_genders ?? null, countries: v.insights?.audience_countries ?? null, cities: v.insights?.audience_cities ?? null, types: v.insights?.audience_types ?? null },
    clicks: a.has_advanced_access ? { website: v.insights?.website_clicks, phone: v.insights?.phone_number_clicks, email: v.insights?.email_clicks, address: v.insights?.address_clicks, app_download: v.insights?.app_download_clicks, lead_submissions: v.insights?.lead_submissions } : undefined,
    timeline,
    notes: [
      'TikTok numbers are 24-48 hours behind.',
      'impression_sources shows where views came from (For You, Follow, profile, search, sound, hashtag...).',
      ...(a.has_advanced_access ? [] : ['Profile views and link clicks per post need a TikTok account with Advanced Access or a Verified Business Account.']),
    ],
  };
}
