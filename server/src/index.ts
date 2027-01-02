import { config } from './config.js';
import { logger } from './logger.js';
import { migrate } from './migrate.js';
import { buildApp } from './app.js';
import { enqueue, registerJob, startWorker, stopWorker } from './jobs.js';
import { closeDb, sql } from './db.js';
import { cleanupSessions } from './services/auth.js';
import './services/competitors.js';
import './services/abtests.js';
import './services/pinterest.js';
import './services/pinterestTrends.js';
import './services/pinterestAnalytics.js';
import './services/postInsights.js';
import './services/postMedia.js';
import './services/tiktok.js';
import './services/tiktokPosts.js';
import './services/tiktokInsights.js';
import './services/tiktokComments.js';
import './services/tiktokWebhooks.js';
import './services/youtube.js';
import './services/youtubePosts.js';
import './services/youtubeInsights.js';
import './services/youtubeComments.js';

registerJob('maintenance.daily', async () => {
  await cleanupSessions();
  await sql`DELETE FROM webhook_events WHERE received_at < now() - interval '30 days'`;
  await sql`DELETE FROM jobs WHERE status IN ('done') AND finished_at < now() - interval '3 days'`;
  await sql`DELETE FROM jobs WHERE status IN ('failed') AND finished_at < now() - interval '30 days'`;
  await sql`DELETE FROM competitor_scans WHERE started_at < now() - interval '180 days'`;
  await sql`DELETE FROM media_insight_snapshots WHERE captured_at < now() - interval '730 days'`;
  await sql`DELETE FROM tracked_media WHERE next_snapshot_at IS NULL AND posted_at < now() - interval '730 days'`;
  await sql`DELETE FROM pinterest_trend_snapshots WHERE captured_on < now() - interval '730 days'`;
  await sql`DELETE FROM flow_runs WHERE status IN ('done','cancelled','failed') AND updated_at < now() - interval '90 days'`;
  // tracked links of tests that ended more than a year ago
  await sql`DELETE FROM ab_links l WHERE l.created_at < now() - interval '365 days' AND NOT EXISTS (SELECT 1 FROM ab_assignments s JOIN ab_tests t ON t.id = s.test_id WHERE s.id = ANY(l.assignment_ids) AND t.status <> 'completed')`;
  await enqueue('maintenance.daily', {}, { delayMs: 24 * 3600_000, dedupeKey: 'maintenance.daily' });
});

async function main() {
  await migrate((m) => logger.info(m));
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  if (config.runWorker) {
    startWorker();
    await enqueue('maintenance.daily', {}, { delayMs: 60_000, dedupeKey: 'maintenance.daily' });
    await enqueue('accounts.refresh_tokens', {}, { delayMs: 5 * 60_000, dedupeKey: 'accounts.refresh_tokens' });
    await enqueue('competitors.tick', {}, { delayMs: 30_000, dedupeKey: 'competitors.tick' });
    await enqueue('abtests.tick', {}, { delayMs: 2 * 60_000, dedupeKey: 'abtests.tick' });
    await enqueue('pinterest.refresh_tokens', {}, { delayMs: 6 * 60_000, dedupeKey: 'pinterest.refresh_tokens' });
    await enqueue('pinterest.trends.tick', {}, { delayMs: 90_000, dedupeKey: 'pinterest.trends.tick' });
    await enqueue('post_insights.tick', {}, { delayMs: 3 * 60_000, dedupeKey: 'post_insights.tick' });
    await enqueue('media.cleanup', {}, { delayMs: 4 * 60_000, dedupeKey: 'media.cleanup' });
    await enqueue('pinterest.analytics.tick', {}, { delayMs: 10 * 60_000, dedupeKey: 'pinterest.analytics.tick' });
    await enqueue('tiktok.refresh_tokens', {}, { delayMs: 7 * 60_000, dedupeKey: 'tiktok.refresh_tokens' });
    await enqueue('tiktok.insights.tick', {}, { delayMs: 12 * 60_000, dedupeKey: 'tiktok.insights.tick' });
    await enqueue('tiktok.comments.poll', {}, { delayMs: 8 * 60_000, dedupeKey: 'tiktok.comments.poll' });
    await enqueue('youtube.refresh_tokens', {}, { delayMs: 9 * 60_000, dedupeKey: 'youtube.refresh_tokens' });
    await enqueue('youtube.insights.tick', {}, { delayMs: 14 * 60_000, dedupeKey: 'youtube.insights.tick' });
    await enqueue('youtube.comments.poll', {}, { delayMs: 11 * 60_000, dedupeKey: 'youtube.comments.poll' });
  }
  logger.info({ url: config.publicUrl }, 'igauto started');
  if (config.setupCode) {
    // Repeat the setup code in the log (every 10 minutes) until the owner account exists
    const announce = async () => {
      const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM users`;
      if (r!.n === 0) logger.warn(`No owner account yet. First-run setup code: ${config.setupCode}`);
      return r!.n === 0;
    };
    if (await announce()) {
      const timer = setInterval(() => {
        announce().then((stillNeeded) => { if (!stillNeeded) clearInterval(timer); }).catch(() => {});
      }, 10 * 60_000);
      timer.unref();
    }
  }

  const shutdown = async (sig: string) => {
    logger.info({ sig }, 'shutting down');
    try {
      await app.close();
      await stopWorker();
      await closeDb();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
