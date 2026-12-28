import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { accountInWs } from '../context.js';
import { RetryLater, enqueue, registerJob } from '../jobs.js';
import { getAccount, clientFor, handleGraphError } from './accounts.js';
import { emit } from './events.js';
import { logger } from '../logger.js';
import { MediaProblem, mediaUrlsForPublish, resolvePostMedia } from './postMedia.js';

export const POST_TYPES = ['image', 'carousel', 'reel', 'story_image', 'story_video'] as const;

export const postInputSchema = z.object({
  account_id: z.string().uuid(),
  post_type: z.enum(POST_TYPES),
  /** Public URLs, igauto media URLs, Google Drive / Dropbox share links, or media ids from an upload */
  media_urls: z.array(z.string().min(1).max(2000)).max(10).default([]),
  /** Media ids from upload_media / create_upload_link / import_media_from_url (added after media_urls) */
  media_ids: z.array(z.string().uuid()).max(10).default([]),
  caption: z.string().max(2200).default(''),
  share_to_feed: z.boolean().default(true),
  /** Instagram's "AI info" label (self-disclosure that the post was made or edited with AI) */
  is_ai_generated: z.boolean().default(false),
  scheduled_at: z.string().datetime({ offset: true }).optional(),
});

export async function listPosts(accountId?: string) {
  return sql`
    SELECT p.*, a.username AS account_username FROM scheduled_posts p JOIN ig_accounts a ON a.id = p.account_id
    WHERE (${accountId ?? null}::uuid IS NULL OR p.account_id = ${accountId ?? null}::uuid)
      AND ${accountInWs('p.account_id')}
    ORDER BY p.scheduled_at DESC LIMIT 300`;
}

export async function createPost(raw: unknown) {
  const p = postInputSchema.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid post', p.error.issues.slice(0, 10));
  const i = p.data;
  const refs = [...i.media_urls, ...i.media_ids].map((r) => r.trim()).filter(Boolean);
  if (!refs.length) throw new HttpError(400, 'Give the media: media_ids from an upload, or media_urls (public link, Google Drive or Dropbox share link)');
  if (refs.length > 10) throw new HttpError(400, 'A post can have up to 10 media items');
  if (i.post_type === 'carousel' && refs.length < 2) throw new HttpError(400, 'A carousel needs 2 to 10 items');
  if (i.post_type !== 'carousel' && refs.length !== 1) throw new HttpError(400, 'This post type takes exactly one media item');
  await getAccount(i.account_id);
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date();
  const media = await resolvePostMedia(refs, i.post_type);
  const [row] = await sql`
    INSERT INTO scheduled_posts (account_id, post_type, media_urls, media_ids, caption, share_to_feed, is_ai_generated, scheduled_at)
    VALUES (${i.account_id}, ${i.post_type}, ${media.urls}, ${media.ids}, ${i.caption}, ${i.share_to_feed}, ${i.is_ai_generated}, ${when})
    RETURNING *`;
  await enqueue('post.publish', { postId: row!.id }, { runAt: when, maxAttempts: 3, dedupeKey: `post:${row!.id}` });
  return row!;
}

export async function cancelPost(id: string) {
  const r = await sql`UPDATE scheduled_posts SET status = 'cancelled', updated_at = now() WHERE id = ${id} AND status = 'scheduled' AND ${accountInWs('account_id')} RETURNING *`;
  if (!r.length) throw new HttpError(409, 'Only scheduled posts can be cancelled');
  return r[0];
}

export async function deletePost(id: string) {
  await sql`DELETE FROM scheduled_posts WHERE id = ${id} AND status <> 'publishing' AND ${accountInWs('account_id')}`;
}

function isVideo(url: string) {
  return /\.(mp4|mov|m4v|webm)(\?|$)/i.test(url);
}

registerJob('post.publish', async ({ postId }, job) => {
  const [post] = await sql`SELECT * FROM scheduled_posts WHERE id = ${postId}`;
  if (!post || !['scheduled', 'publishing'].includes(post.status)) return;
  const account = await getAccount(post.account_id);
  const client = clientFor(account);
  if (!post.container_id) {
    // Uploaded / imported media: wait until it is ready, then use its final public URL
    try {
      const media = await mediaUrlsForPublish(post as any);
      if (media.changed) {
        await sql`UPDATE scheduled_posts SET media_urls = ${media.urls} WHERE id = ${postId}`;
        post.media_urls = media.urls;
      }
    } catch (err: any) {
      if (!(err instanceof MediaProblem)) throw err; // RetryLater: still processing
      await sql`UPDATE scheduled_posts SET status = 'failed', error = ${String(err.message).slice(0, 1000)}, updated_at = now() WHERE id = ${postId}`;
      await emit({ type: 'post.failed', accountId: account.id, data: { post_id: postId, error: err.message } });
      return;
    }
  }
  await sql`UPDATE scheduled_posts SET status = 'publishing', attempts = attempts + 1, updated_at = now() WHERE id = ${postId}`;
  try {
    let containerId: string = post.container_id;
    if (!containerId) {
      const caption = post.caption || undefined;
      // AI info label: set on the post's own container only (Meta rejects it on carousel children).
      const ai = post.is_ai_generated ? { is_ai_generated: true } : {};
      switch (post.post_type) {
        case 'image':
          containerId = (await client.createContainer({ image_url: post.media_urls[0], caption, ...ai })).id;
          break;
        case 'reel':
          containerId = (await client.createContainer({ media_type: 'REELS', video_url: post.media_urls[0], caption, share_to_feed: post.share_to_feed, ...ai })).id;
          break;
        case 'story_image':
          containerId = (await client.createContainer({ media_type: 'STORIES', image_url: post.media_urls[0], ...ai })).id;
          break;
        case 'story_video':
          containerId = (await client.createContainer({ media_type: 'STORIES', video_url: post.media_urls[0], ...ai })).id;
          break;
        case 'carousel': {
          const children: string[] = [];
          for (const url of post.media_urls as string[]) {
            const c = isVideo(url)
              ? await client.createContainer({ media_type: 'VIDEO', video_url: url, is_carousel_item: true })
              : await client.createContainer({ image_url: url, is_carousel_item: true });
            children.push(c.id);
          }
          containerId = (await client.createContainer({ media_type: 'CAROUSEL', children: children.join(','), caption, ...ai })).id;
          break;
        }
      }
      await sql`UPDATE scheduled_posts SET container_id = ${containerId} WHERE id = ${postId}`;
    }
    const st = await client.containerStatus(containerId);
    if (st.status_code === 'IN_PROGRESS') {
      if (Date.now() - Math.max(new Date(post.scheduled_at).getTime(), new Date(post.created_at).getTime()) > 45 * 60_000) {
        throw new Error('Media processing timed out');
      }
      throw new RetryLater('container still processing', 15_000);
    }
    if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') throw new Error(`Media container ${st.status_code}: ${st.status ?? ''}`);
    const pub = await client.publishContainer(containerId);
    let permalink: string | null = null;
    try {
      permalink = (await client.getMedia(pub.id)).permalink ?? null;
    } catch {}
    let aiConfirmed: boolean | null = null;
    if (post.is_ai_generated) {
      // Read the label back from Instagram so the user can see it really stuck.
      try {
        const m = await client.get(pub.id, { fields: 'is_ai_generated' });
        if (typeof m?.is_ai_generated === 'boolean') aiConfirmed = m.is_ai_generated;
      } catch {}
    }
    await sql`UPDATE scheduled_posts SET status = 'published', ig_media_id = ${pub.id}, permalink = ${permalink}, ai_label_confirmed = ${aiConfirmed}, error = NULL, updated_at = now() WHERE id = ${postId}`;
    await emit({ type: 'post.published', accountId: account.id, data: { post_id: postId, media_id: pub.id, permalink, is_ai_generated: post.is_ai_generated, ai_label_confirmed: aiConfirmed } });
  } catch (err: any) {
    if (err instanceof RetryLater) throw err;
    await handleGraphError(account, err);
    const final = job.attempts >= 3;
    logger.warn({ err: err.message, postId }, 'publish failed');
    let message = String(err.message);
    if (post.is_ai_generated && /is_ai_generated/i.test(message)) {
      message = `Instagram did not accept the AI label for this post: ${message}. Turn the AI label off or post it from the Instagram app.`;
    }
    await sql`UPDATE scheduled_posts SET status = ${final ? 'failed' : 'scheduled'}, error = ${message.slice(0, 1000)}, updated_at = now() WHERE id = ${postId}`;
    if (final) await emit({ type: 'post.failed', accountId: account.id, data: { post_id: postId, error: message } });
    throw err;
  }
});

export async function publishingLimit(accountId: string) {
  const a = await getAccount(accountId);
  try {
    return await clientFor(a).publishingLimit();
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
}
