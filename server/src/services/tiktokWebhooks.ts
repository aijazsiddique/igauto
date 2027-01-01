import { registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { handlePostEvent } from './tiktokPosts.js';
import { handleCommentEvent } from './tiktokComments.js';

/** TikTok webhook events, queued by /webhooks/tiktok after the signature check */
registerJob('tiktok.webhook', async ({ event, user_openid, content }: { event: string; user_openid: string; content: any }) => {
  if (event.startsWith('post.publish.')) return handlePostEvent(event, content);
  if (event === 'comment.update') return handleCommentEvent(user_openid, content);
  logger.info({ event }, 'tiktok webhook event ignored');
});
