import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { YouTubeClient, YouTubeError, bestThumb, explainYouTubeError, parseDuration, quotaDay, reportRows } from '../youtubeApi.js';
import { YouTubeChannelRow, getChannel, syncChannelProfile, withYouTube } from './youtube.js';

/**
 * YouTube insights for the connected channels' own videos.
 * Data API: the video list and public counters (views, likes, comments), read often and cheaply (1 unit per 50 videos).
 * Analytics API: channel and video analytics (watch time, average view duration and percentage, subscribers gained,
 * shares, engaged views, traffic sources, audience retention, demographics, countries). YouTube reports these 48-72 hours late.
 */

const DELAY_NOTE = 'YouTube Analytics reports watch time, retention, traffic sources and audience 48-72 hours late. Views, likes and comments counters are live.';
const num = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const int = (v: unknown) => { const n = num(v); return n == null ? null : Math.round(n); };
const dayStr = (d: Date) => quotaDay(d); // YouTube Analytics days are Pacific days

// ---------------------------------------------------------------- videos (Data API)

export async function syncVideos(c: YouTubeChannelRow, opts: { pages?: number; videoIds?: string[] } = {}) {
  let ids: string[] = opts.videoIds ?? [];
  if (!ids.length) {
    if (!c.uploads_playlist_id) return 0;
    let token: string | undefined;
    for (let page = 0; page < (opts.pages ?? 2); page++) {
      const r: any = await withYouTube(c, (cl) => cl.playlistItems(c.uploads_playlist_id!, token));
      for (const it of r.items ?? []) if (it.contentDetails?.videoId) ids.push(String(it.contentDetails.videoId));
      token = r.nextPageToken;
      if (!token) break;
    }
  }
  ids = [...new Set(ids)];
  let saved = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const r: any = await withYouTube(c, (cl) => cl.videos(ids.slice(i, i + 50)));
    for (const v of r.items ?? []) {
      await saveVideo(c, v);
      saved++;
    }
  }
  await sql`UPDATE youtube_channels SET videos_synced_at = now() WHERE id = ${c.id}`;
  return saved;
}

async function saveVideo(c: YouTubeChannelRow, v: any) {
  const s = v.snippet ?? {};
  const st = v.statistics ?? {};
  const dur = parseDuration(v.contentDetails?.duration);
  const live = s.liveBroadcastContent ?? 'none';
  // a first guess until YouTube Analytics says what it is (Shorts are up to 3 minutes)
  const guess = v.liveStreamingDetails ? 'LIVE_STREAM' : dur != null && dur <= 180 ? 'SHORTS?' : 'VIDEO_ON_DEMAND';
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO youtube_videos (channel_id, video_id, title, description, published_at, publish_at, duration_s, content_type, privacy, upload_status, live,
      thumbnail_url, tags, category_id, views, likes, comments, synced_at)
    VALUES (${c.id}, ${v.id}, ${s.title ?? null}, ${s.description ?? null}, ${s.publishedAt ?? null}, ${v.status?.publishAt ?? null}, ${dur}, ${guess},
      ${v.status?.privacyStatus ?? null}, ${v.status?.uploadStatus ?? null}, ${live}, ${bestThumb(s.thumbnails)}, ${s.tags ?? null}, ${s.categoryId ?? null},
      ${int(st.viewCount)}, ${int(st.likeCount)}, ${int(st.commentCount)}, now())
    ON CONFLICT (channel_id, video_id) DO UPDATE SET
      title = EXCLUDED.title, description = EXCLUDED.description, published_at = EXCLUDED.published_at, publish_at = EXCLUDED.publish_at,
      duration_s = COALESCE(EXCLUDED.duration_s, youtube_videos.duration_s),
      content_type = CASE WHEN youtube_videos.content_type IS NULL OR youtube_videos.content_type = 'SHORTS?' OR youtube_videos.content_type = 'VIDEO_ON_DEMAND' AND youtube_videos.analytics_at IS NULL
                          THEN EXCLUDED.content_type ELSE youtube_videos.content_type END,
      privacy = EXCLUDED.privacy, upload_status = EXCLUDED.upload_status, live = EXCLUDED.live, thumbnail_url = EXCLUDED.thumbnail_url,
      tags = EXCLUDED.tags, category_id = EXCLUDED.category_id,
      views = COALESCE(EXCLUDED.views, youtube_videos.views), likes = COALESCE(EXCLUDED.likes, youtube_videos.likes),
      comments = COALESCE(EXCLUDED.comments, youtube_videos.comments), synced_at = now()
    RETURNING id`;
  return row!.id;
}

// ---------------------------------------------------------------- analytics (Analytics API)

const DAY_METRICS = 'views,engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,dislikes,comments,shares,videosAddedToPlaylists';
const DAY_METRICS_CORE = 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares';
const VIDEO_METRICS = 'views,engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares';
const VIDEO_METRICS_CORE = 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,comments,shares';

/** A report, retried with fewer metrics or dimensions when YouTube refuses the combination (HTTP 400) */
async function report(cl: YouTubeClient, tries: Record<string, any>[]) {
  let last: unknown;
  for (const q of tries) {
    try {
      return await cl.report(q);
    } catch (err) {
      last = err;
      if (!(err instanceof YouTubeError) || err.status !== 400) throw err;
    }
  }
  throw last;
}

export async function syncAnalytics(c: YouTubeChannelRow, opts: { days?: number } = {}) {
  const end = dayStr(new Date());
  const [{ have }] = (await sql`SELECT count(*)::int AS have FROM youtube_daily_metrics WHERE channel_id = ${c.id}`) as any;
  const days = opts.days ?? (have ? 14 : 90);
  const start = dayStr(new Date(Date.now() - days * 86400_000));
  await withYouTube(c, async (cl) => {
    // 1) channel per day
    const daily = reportRows(await report(cl, [
      { startDate: start, endDate: end, dimensions: 'day', metrics: DAY_METRICS, sort: 'day' },
      { startDate: start, endDate: end, dimensions: 'day', metrics: DAY_METRICS_CORE, sort: 'day' },
    ]));
    for (const r of daily) {
      await sql`
        INSERT INTO youtube_daily_metrics (channel_id, date, views, engaged_views, watch_minutes, avg_view_duration_s, avg_view_percentage,
          subscribers_gained, subscribers_lost, likes, dislikes, comments, shares, playlist_adds, updated_at)
        VALUES (${c.id}, ${r.day}, ${int(r.views)}, ${int(r.engagedViews)}, ${num(r.estimatedMinutesWatched)}, ${num(r.averageViewDuration)},
          ${num(r.averageViewPercentage)}, ${int(r.subscribersGained)}, ${int(r.subscribersLost)}, ${int(r.likes)}, ${int(r.dislikes)}, ${int(r.comments)},
          ${int(r.shares)}, ${int(r.videosAddedToPlaylists)}, now())
        ON CONFLICT (channel_id, date) DO UPDATE SET views = EXCLUDED.views, engaged_views = EXCLUDED.engaged_views, watch_minutes = EXCLUDED.watch_minutes,
          avg_view_duration_s = EXCLUDED.avg_view_duration_s, avg_view_percentage = EXCLUDED.avg_view_percentage,
          subscribers_gained = EXCLUDED.subscribers_gained, subscribers_lost = EXCLUDED.subscribers_lost, likes = EXCLUDED.likes, dislikes = EXCLUDED.dislikes,
          comments = EXCLUDED.comments, shares = EXCLUDED.shares, playlist_adds = EXCLUDED.playlist_adds, updated_at = now()`;
    }
    // 2) per day and content type (Shorts / videos / live)
    try {
      const byType = reportRows(await cl.report({ startDate: start, endDate: end, dimensions: 'day,creatorContentType', metrics: 'views,estimatedMinutesWatched', sort: 'day' }));
      const grouped = new Map<string, Record<string, { views: number; watch_minutes: number }>>();
      for (const r of byType) {
        const g = grouped.get(r.day) ?? {};
        g[String(r.creatorContentType)] = { views: Number(r.views) || 0, watch_minutes: Number(r.estimatedMinutesWatched) || 0 };
        grouped.set(r.day, g);
      }
      for (const [day, g] of grouped) await sql`UPDATE youtube_daily_metrics SET by_type = ${sql.json(g)} WHERE channel_id = ${c.id} AND date = ${day}`;
    } catch (err) {
      if (!(err instanceof YouTubeError) || err.status !== 400) throw err;
    }
    // 3) lifetime analytics per video (top 200 by views), with the content type when YouTube gives it
    const since = c.published_at ? dayStr(new Date(c.published_at)) : '2005-02-14';
    const vids = reportRows(await report(cl, [
      { startDate: since, endDate: end, dimensions: 'video,creatorContentType', metrics: VIDEO_METRICS, sort: '-views', maxResults: 200 },
      { startDate: since, endDate: end, dimensions: 'video', metrics: VIDEO_METRICS, sort: '-views', maxResults: 200 },
      { startDate: since, endDate: end, dimensions: 'video', metrics: VIDEO_METRICS_CORE, sort: '-views', maxResults: 200 },
    ]));
    for (const r of vids) {
      const type = r.creatorContentType ? String(r.creatorContentType) : null;
      await sql`
        UPDATE youtube_videos SET engaged_views = ${int(r.engagedViews)}, watch_minutes = ${num(r.estimatedMinutesWatched)},
          avg_view_duration_s = ${num(r.averageViewDuration)}, avg_view_percentage = ${num(r.averageViewPercentage)},
          subscribers_gained = ${int(r.subscribersGained)}, subscribers_lost = ${int(r.subscribersLost)}, shares = ${int(r.shares)},
          content_type = COALESCE(${type && type !== 'UNSPECIFIED' ? type : null}, content_type), analytics_at = now()
        WHERE channel_id = ${c.id} AND video_id = ${String(r.video)}`;
    }
    // 4) audience of the last 28 days
    const a28 = dayStr(new Date(Date.now() - 28 * 86400_000));
    const audience: any = { period: `${a28} to ${end}`, at: new Date().toISOString() };
    const part = async (key: string, q: Record<string, any>, map: (rows: any[]) => any) => {
      try {
        audience[key] = map(reportRows(await cl.report({ startDate: a28, endDate: end, ...q })));
      } catch (err) {
        if (!(err instanceof YouTubeError) || err.status !== 400) throw err;
        audience[key] = null;
      }
    };
    await part('age_gender', { dimensions: 'ageGroup,gender', metrics: 'viewerPercentage', sort: 'gender,ageGroup' }, (rows) =>
      rows.map((r) => ({ age: r.ageGroup, gender: r.gender, percent: num(r.viewerPercentage) })));
    await part('countries', { dimensions: 'country', metrics: 'views,estimatedMinutesWatched,subscribersGained', sort: '-views', maxResults: 25 }, (rows) =>
      rows.slice(0, 25).map((r) => ({ country: r.country, views: int(r.views), watch_minutes: num(r.estimatedMinutesWatched), subscribers_gained: int(r.subscribersGained) })));
    await part('traffic_sources', { dimensions: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' }, (rows) =>
      rows.map((r) => ({ source: r.insightTrafficSourceType, views: int(r.views), watch_minutes: num(r.estimatedMinutesWatched) })));
    await part('subscribed', { dimensions: 'subscribedStatus', metrics: 'views,estimatedMinutesWatched,averageViewDuration' }, (rows) =>
      rows.map((r) => ({ status: r.subscribedStatus, views: int(r.views), watch_minutes: num(r.estimatedMinutesWatched), avg_view_duration_s: num(r.averageViewDuration) })));
    // reach (thumbnail impressions and click rate, added to YouTube Analytics in Jan 2026; the metric name is not in every doc)
    await part('reach', { metrics: 'videoThumbnailImpressions,videoThumbnailImpressionsClickRate' }, (rows) =>
      rows[0] ? { thumbnail_impressions: int(rows[0].videoThumbnailImpressions), click_rate: num(rows[0].videoThumbnailImpressionsClickRate) } : null);
    await sql`UPDATE youtube_channels SET audience = ${sql.json(audience)}, insights_synced_at = now() WHERE id = ${c.id}`;
  });
}

// ---------------------------------------------------------------- snapshots (views over time)

/** How often to snapshot a video of this age: hourly for 48h, every 6 hours to day 7, daily to day 30 */
export function snapshotGapMs(ageMs: number): number | null {
  const h = 3600_000;
  if (ageMs < 48 * h) return h;
  if (ageMs < 7 * 24 * h) return 6 * h;
  if (ageMs < 30 * 24 * h) return 24 * h;
  return null;
}

export async function takeSnapshots(c: YouTubeChannelRow) {
  const vids = await sql<{ id: string; video_id: string; published_at: Date; last: Date | null }[]>`
    SELECT v.id, v.video_id, v.published_at, (SELECT max(taken_at) FROM youtube_video_snapshots s WHERE s.video_id = v.id) AS last
    FROM youtube_videos v WHERE v.channel_id = ${c.id} AND v.privacy = 'public' AND v.published_at > now() - interval '30 days'`;
  const due = vids.filter((v) => {
    const gap = snapshotGapMs(Date.now() - new Date(v.published_at).getTime());
    return gap != null && (!v.last || Date.now() - new Date(v.last).getTime() >= gap - 5 * 60_000);
  });
  for (let i = 0; i < due.length; i += 50) {
    const batch = due.slice(i, i + 50);
    const r: any = await withYouTube(c, (cl) => cl.videos(batch.map((b) => b.video_id), 'statistics'));
    for (const v of r.items ?? []) {
      const row = batch.find((b) => b.video_id === v.id);
      if (!row) continue;
      const st = v.statistics ?? {};
      await sql`INSERT INTO youtube_video_snapshots (video_id, views, likes, comments) VALUES (${row.id}, ${int(st.viewCount)}, ${int(st.likeCount)}, ${int(st.commentCount)})`;
      await sql`UPDATE youtube_videos SET views = ${int(st.viewCount)}, likes = ${int(st.likeCount)}, comments = ${int(st.commentCount)} WHERE id = ${row.id}`;
    }
  }
  return due.length;
}

// ---------------------------------------------------------------- background

export async function fullSync(channelId: string) {
  const [c] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${channelId}`;
  if (!c || c.status !== 'active') return;
  await syncChannelProfile(c).catch((err) => logger.warn({ err: err.message }, 'youtube profile sync failed'));
  const [fresh] = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE id = ${channelId}`;
  await syncVideos(fresh!, { pages: 4 });
  try {
    await syncAnalytics(fresh!);
  } catch (err) {
    // Analytics can be unavailable (API not enabled, new channel): the video list still works
    logger.warn({ channelId, err: explainYouTubeError(err) }, 'youtube analytics sync failed');
    await sql`UPDATE youtube_channels SET status_message = ${`Analytics: ${explainYouTubeError(err)}`.slice(0, 500)} WHERE id = ${channelId} AND status = 'active'`;
  }
  await takeSnapshots(fresh!);
}

registerJob('youtube.insights.sync', async ({ channelId }) => {
  await fullSync(channelId);
});

export async function insightsTick() {
  const chans = await sql<YouTubeChannelRow[]>`SELECT * FROM youtube_channels WHERE status = 'active'`;
  for (const c of chans) {
    try {
      if (!c.videos_synced_at || Date.now() - new Date(c.videos_synced_at).getTime() > 6 * 3600_000) {
        await syncChannelProfile(c).catch(() => {});
        await syncVideos(c, { pages: 2 });
      }
      if (!c.insights_synced_at || Date.now() - new Date(c.insights_synced_at).getTime() > 12 * 3600_000) {
        await syncAnalytics(c).catch((err) => logger.warn({ channelId: c.id, err: explainYouTubeError(err) }, 'youtube analytics sync failed'));
      }
      if (c.post_tracking) await takeSnapshots(c);
    } catch (err: any) {
      logger.warn({ channelId: c.id, err: explainYouTubeError(err) }, 'youtube insights tick failed');
    }
  }
}

registerJob('youtube.insights.tick', async () => {
  try {
    await insightsTick();
  } finally {
    await enqueue('youtube.insights.tick', {}, { delayMs: 60 * 60_000, dedupeKey: 'youtube.insights.tick' });
  }
});

// ---------------------------------------------------------------- reading

const sum = (rows: any[], k: string) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);

async function refreshNow(c: YouTubeChannelRow) {
  if (c.insights_synced_at && Date.now() - new Date(c.insights_synced_at).getTime() < 10 * 60_000) return;
  try {
    await syncChannelProfile(c);
    await syncVideos(c, { pages: 2 });
    await syncAnalytics(c, { days: 14 });
  } catch (err) {
    if (err instanceof YouTubeError) throw new HttpError(err.isQuota ? 429 : 400, explainYouTubeError(err));
    throw err;
  }
}

export async function channelInsights(id: string, opts: { days?: number; refresh?: boolean } = {}) {
  let c = await getChannel(id);
  if (opts.refresh) {
    await refreshNow(c);
    c = await getChannel(id);
  }
  const days = Math.min(Math.max(opts.days ?? 28, 1), 365);
  const rows = await sql`
    SELECT date::text AS date, views, engaged_views, watch_minutes, avg_view_duration_s, avg_view_percentage, subscribers_gained, subscribers_lost,
      likes, dislikes, comments, shares, playlist_adds, by_type
    FROM youtube_daily_metrics WHERE channel_id = ${c.id} AND date >= (current_date - ${days}::int) ORDER BY date`;
  const byType: Record<string, { views: number; watch_minutes: number }> = {};
  for (const r of rows as any[]) for (const [k, v] of Object.entries<any>(r.by_type ?? {})) {
    byType[k] = byType[k] ?? { views: 0, watch_minutes: 0 };
    byType[k]!.views += v.views ?? 0;
    byType[k]!.watch_minutes += v.watch_minutes ?? 0;
  }
  const views = sum(rows, 'views');
  const watch = sum(rows, 'watch_minutes');
  return {
    channel: c.title,
    subscribers: c.hidden_subscriber_count ? null : c.subscriber_count,
    total_views: c.view_count,
    videos: c.video_count,
    period_days: days,
    data_delay: DELAY_NOTE,
    totals: {
      views,
      engaged_views: sum(rows, 'engaged_views'),
      watch_hours: Math.round((watch / 60) * 10) / 10,
      avg_view_duration_s: views ? Math.round((watch * 60) / views) : null,
      subscribers_gained: sum(rows, 'subscribers_gained'),
      subscribers_lost: sum(rows, 'subscribers_lost'),
      net_subscribers: sum(rows, 'subscribers_gained') - sum(rows, 'subscribers_lost'),
      likes: sum(rows, 'likes'),
      comments: sum(rows, 'comments'),
      shares: sum(rows, 'shares'),
      playlist_adds: sum(rows, 'playlist_adds'),
    },
    by_content_type: byType,
    audience: c.audience ?? null,
    daily: rows.map((r: any) => ({ ...r, by_type: undefined })),
    synced_at: c.insights_synced_at,
  };
}

function rates(v: any) {
  const views = Number(v.views) || 0;
  const per = (x: any) => (views && x != null ? Math.round((Number(x) / views) * 100000) / 1000 : null); // percent
  const ageH = v.published_at ? Math.max(1, (Date.now() - new Date(v.published_at).getTime()) / 3600_000) : null;
  return {
    like_rate_pct: per(v.likes),
    comment_rate_pct: per(v.comments),
    share_rate_pct: per(v.shares),
    subs_per_1000_views: views && v.subscribers_gained != null ? Math.round((Number(v.subscribers_gained) / views) * 100000) / 100 : null,
    views_per_hour: ageH && views ? Math.round((views / ageH) * 10) / 10 : null,
    watch_share_pct: v.avg_view_percentage != null ? Number(v.avg_view_percentage) : null,
  };
}

const VIDEO_SORTS: Record<string, string> = {
  recent: 'published_at DESC NULLS LAST',
  views: 'views DESC NULLS LAST',
  likes: 'likes DESC NULLS LAST',
  watch: 'watch_minutes DESC NULLS LAST',
  retention: 'avg_view_percentage DESC NULLS LAST',
  subscribers: 'subscribers_gained DESC NULLS LAST',
};

export async function listVideoInsights(id: string, opts: { limit?: number; sort?: string; type?: string; refresh?: boolean } = {}) {
  const c = await getChannel(id);
  if (opts.refresh) await refreshNow(c);
  const order = VIDEO_SORTS[opts.sort ?? 'recent'] ?? VIDEO_SORTS.recent!;
  const type = opts.type === 'shorts' ? 'SHORTS' : opts.type === 'videos' ? 'VIDEO_ON_DEMAND' : opts.type === 'live' ? 'LIVE_STREAM' : null;
  const rows = await sql`
    SELECT id, video_id, title, published_at, publish_at, duration_s, content_type, privacy, upload_status, live, thumbnail_url, views, likes, comments,
      engaged_views, watch_minutes, avg_view_duration_s, avg_view_percentage, subscribers_gained, subscribers_lost, shares, analytics_at, synced_at
    FROM youtube_videos WHERE channel_id = ${c.id}
      AND (${type}::text IS NULL OR content_type = ${type} OR (${type} = 'SHORTS' AND content_type = 'SHORTS?'))
    ORDER BY ${sql.unsafe(order)} LIMIT ${Math.min(Math.max(opts.limit ?? 50, 1), 200)}`;
  return {
    channel: c.title,
    data_delay: DELAY_NOTE,
    videos: rows.map((v: any) => ({
      ...v,
      url: v.content_type?.startsWith('SHORTS') ? `https://www.youtube.com/shorts/${v.video_id}` : `https://www.youtube.com/watch?v=${v.video_id}`,
      is_short: v.content_type === 'SHORTS' ? true : v.content_type === 'SHORTS?' ? 'probably (3 minutes or less; YouTube Analytics confirms later)' : false,
      ...rates(v),
    })),
  };
}

/** Everything for one video. Retention, traffic sources, countries and demographics are read from YouTube at most every 6 hours. */
export async function videoInsights(id: string, videoId: string, opts: { refresh?: boolean } = {}) {
  const c = await getChannel(id);
  let [v] = await sql<any[]>`SELECT * FROM youtube_videos WHERE channel_id = ${c.id} AND video_id = ${videoId}`;
  if (!v) {
    try {
      await syncVideos(c, { videoIds: [videoId] });
    } catch (err) {
      if (err instanceof YouTubeError) throw new HttpError(400, explainYouTubeError(err));
      throw err;
    }
    [v] = await sql<any[]>`SELECT * FROM youtube_videos WHERE channel_id = ${c.id} AND video_id = ${videoId}`;
    if (!v) throw new HttpError(404, 'This video is not on the channel (or igauto can not see it)');
  }
  const stale = !v.insights_at || Date.now() - new Date(v.insights_at).getTime() > 6 * 3600_000;
  if (opts.refresh || stale) {
    try {
      await syncVideos(c, { videoIds: [videoId] });
      const detail = await withYouTube(c, (cl) => videoDetail(cl, v));
      await sql`UPDATE youtube_videos SET insights = ${sql.json(detail)}, insights_at = now() WHERE id = ${v.id}`;
    } catch (err) {
      if (!v.insights) {
        if (err instanceof YouTubeError) throw new HttpError(err.isQuota ? 429 : 400, explainYouTubeError(err));
        throw err;
      }
      logger.info({ err: explainYouTubeError(err) }, 'youtube video detail refresh failed; showing the last copy');
    }
    [v] = await sql<any[]>`SELECT * FROM youtube_videos WHERE id = ${v.id}`;
  }
  const snaps = await sql`SELECT taken_at, views, likes, comments FROM youtube_video_snapshots WHERE video_id = ${v.id} ORDER BY taken_at`;
  const [post] = await sql`SELECT id, first_comment, first_comment_status FROM youtube_posts WHERE channel_id = ${c.id} AND video_id = ${videoId} LIMIT 1`;
  return {
    channel: c.title,
    ...v,
    url: v.content_type?.startsWith('SHORTS') ? `https://www.youtube.com/shorts/${v.video_id}` : `https://www.youtube.com/watch?v=${v.video_id}`,
    ...rates(v),
    snapshots: snaps,
    igauto_post: post ?? null,
    data_delay: DELAY_NOTE,
    not_in_api: 'YouTube\'s API does not give per-video impressions for each traffic source, end screen clicks by element, or "returning viewers" per video.',
  };
}

async function videoDetail(cl: YouTubeClient, v: any) {
  const end = dayStr(new Date());
  const start = v.published_at ? dayStr(new Date(v.published_at)) : dayStr(new Date(Date.now() - 365 * 86400_000));
  const filter = `video==${v.video_id}`;
  const out: any = { period: `${start} to ${end}` };
  const part = async (key: string, q: Record<string, any>, map: (rows: any[]) => any) => {
    try {
      out[key] = map(reportRows(await cl.report({ startDate: start, endDate: end, filters: filter, ...q })));
    } catch (err) {
      if (!(err instanceof YouTubeError) || err.status !== 400) throw err;
      out[key] = null;
    }
  };
  await part('totals', { metrics: VIDEO_METRICS }, (rows) => rows[0] ?? null);
  await part('retention', { dimensions: 'elapsedVideoTimeRatio', metrics: 'audienceWatchRatio,relativeRetentionPerformance' }, (rows) =>
    rows.map((r) => ({ at: num(r.elapsedVideoTimeRatio), watching: num(r.audienceWatchRatio), vs_similar: num(r.relativeRetentionPerformance) })));
  await part('traffic_sources', { dimensions: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' }, (rows) =>
    rows.map((r) => ({ source: r.insightTrafficSourceType, views: int(r.views), watch_minutes: num(r.estimatedMinutesWatched) })));
  await part('countries', { dimensions: 'country', metrics: 'views,estimatedMinutesWatched', sort: '-views', maxResults: 15 }, (rows) =>
    rows.slice(0, 15).map((r) => ({ country: r.country, views: int(r.views), watch_minutes: num(r.estimatedMinutesWatched) })));
  await part('age_gender', { dimensions: 'ageGroup,gender', metrics: 'viewerPercentage', sort: 'gender,ageGroup' }, (rows) =>
    rows.map((r) => ({ age: r.ageGroup, gender: r.gender, percent: num(r.viewerPercentage) })));
  await part('subscribed', { dimensions: 'subscribedStatus', metrics: 'views,averageViewDuration' }, (rows) =>
    rows.map((r) => ({ status: r.subscribedStatus, views: int(r.views), avg_view_duration_s: num(r.averageViewDuration) })));
  await part('daily', { dimensions: 'day', metrics: 'views,estimatedMinutesWatched,subscribersGained,likes,shares', sort: 'day' }, (rows) =>
    rows.slice(-60).map((r) => ({ date: r.day, views: int(r.views), watch_minutes: num(r.estimatedMinutesWatched), subscribers_gained: int(r.subscribersGained), likes: int(r.likes), shares: int(r.shares) })));
  await part('reach', { metrics: 'videoThumbnailImpressions,videoThumbnailImpressionsClickRate' }, (rows) =>
    rows[0] ? { thumbnail_impressions: int(rows[0].videoThumbnailImpressions), click_rate: num(rows[0].videoThumbnailImpressionsClickRate) } : null);
  out.at = new Date().toISOString();
  return out;
}
