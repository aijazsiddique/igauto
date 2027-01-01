import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { accountInWs } from '../context.js';
import { RetryLater, enqueue, registerJob } from '../jobs.js';
import { getAccount, clientFor, handleGraphError } from './accounts.js';
import { GraphError } from '../graph.js';
import { emit } from './events.js';
import { logger } from '../logger.js';
import { MediaProblem, mediaUrlsForPublish, resolvePostMedia } from './postMedia.js';

export const POST_TYPES = ['image', 'carousel', 'reel', 'story_image', 'story_video'] as const;
/** Instagram's comment length limit */
export const FIRST_COMMENT_MAX = 2200;

/** Trim and check a first comment; returns null when empty. */
export function cleanFirstComment(text: unknown, postType: string): string | null {
  if (text == null) return null;
  const t = String(text).trim();
  if (!t) return null;
  if (postType.startsWith('story')) throw new HttpError(400, 'Stories have no comments, so a first comment only works on photo posts, carousels and reels');
  if (t.length > FIRST_COMMENT_MAX) throw new HttpError(400, `The first comment can be up to ${FIRST_COMMENT_MAX} characters`);
  const tags = t.match(/#[\p{L}\p{N}_]+/gu) ?? [];
  if (tags.length > 30) throw new HttpError(400, 'Instagram allows up to 30 hashtags in a comment');
  return t;
}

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
  /** Comment igauto adds on the post right after it publishes (not for stories) */
  first_comment: z.string().max(FIRST_COMMENT_MAX).optional(),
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
  const firstComment = cleanFirstComment(i.first_comment, i.post_type);
  await getAccount(i.account_id);
  const when = i.scheduled_at ? new Date(i.scheduled_at) : new Date();
  const media = await resolvePostMedia(refs, i.post_type);
  const [row] = await sql`
    INSERT INTO scheduled_posts (account_id, post_type, media_urls, media_ids, caption, share_to_feed, is_ai_generated, scheduled_at, first_comment)
    VALUES (${i.account_id}, ${i.post_type}, ${media.urls}, ${media.ids}, ${i.caption}, ${i.share_to_feed}, ${i.is_ai_generated}, ${when}, ${firstComment})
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
    const wantsComment = !!post.first_comment && !String(post.post_type).startsWith('story');
    await sql`UPDATE scheduled_posts SET status = 'published', ig_media_id = ${pub.id}, permalink = ${permalink}, ai_label_confirmed = ${aiConfirmed}, error = NULL,
      first_comment_status = ${wantsComment ? 'pending' : post.first_comment_status ?? null}, updated_at = now() WHERE id = ${postId}`;
    if (wantsComment) await queueFirstComment(postId);
    await emit({ type: 'post.published', accountId: account.id, data: { post_id: postId, media_id: pub.id, permalink, is_ai_generated: post.is_ai_generated, ai_label_confirmed: aiConfirmed, first_comment: wantsComment ? 'pending' : null } });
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

// ---------------- First comment ----------------

const FIRST_COMMENT_ATTEMPTS = 6;

async function queueFirstComment(postId: string) {
  try {
    await enqueue('post.first_comment', { postId }, { maxAttempts: FIRST_COMMENT_ATTEMPTS, dedupeKey: `first_comment:${postId}` });
  } catch (err: any) {
    // The post itself is published; never let the comment step turn it into a failure.
    logger.error({ err: err?.message, postId }, 'could not queue first comment');
    await sql`UPDATE scheduled_posts SET first_comment_status = 'failed', first_comment_error = ${'Could not queue the comment: ' + String(err?.message ?? err).slice(0, 500)} WHERE id = ${postId}`;
  }
}

/** Is our comment already on the post? (a lost response must not lead to a second copy) */
async function findOwnComment(client: ReturnType<typeof clientFor>, mediaId: string, username: string, text: string): Promise<string | null> {
  try {
    const r = await client.listComments(mediaId, 50);
    const hit = (r?.data ?? []).find((c: any) => String(c.text ?? '').trim() === text && (!c.username || String(c.username).toLowerCase() === username.toLowerCase()));
    return hit?.id ?? null;
  } catch {
    return null;
  }
}

registerJob('post.first_comment', async ({ postId }, job) => {
  const [post] = await sql`SELECT * FROM scheduled_posts WHERE id = ${postId}`;
  if (!post || post.status !== 'published' || post.first_comment_status !== 'pending' || !post.first_comment || !post.ig_media_id) return;
  const account = await getAccount(post.account_id);
  const client = clientFor(account);
  const text = String(post.first_comment).trim();
  await sql`UPDATE scheduled_posts SET first_comment_attempts = first_comment_attempts + 1 WHERE id = ${postId}`;
  try {
    let commentId = job.attempts > 1 ? await findOwnComment(client, post.ig_media_id, account.username, text) : null;
    if (!commentId) commentId = String((await client.commentOnMedia(post.ig_media_id, text)).id ?? '') || null;
    await sql`UPDATE scheduled_posts SET first_comment_status = 'posted', first_comment_id = ${commentId}, first_comment_error = NULL, first_comment_at = now(), updated_at = now() WHERE id = ${postId}`;
    await emit({ type: 'post.first_comment_posted', accountId: account.id, data: { post_id: postId, media_id: post.ig_media_id, comment_id: commentId, permalink: post.permalink, text } });
  } catch (err: any) {
    await handleGraphError(account, err);
    const message = String(err?.message ?? err).slice(0, 1000);
    const final = job.attempts >= FIRST_COMMENT_ATTEMPTS || (err instanceof GraphError && err.isAuthError);
    logger.warn({ err: message, postId, attempt: job.attempts }, 'first comment failed');
    await sql`UPDATE scheduled_posts SET first_comment_status = ${final ? 'failed' : 'pending'}, first_comment_error = ${message}, updated_at = now() WHERE id = ${postId}`;
    if (final) {
      await emit({ type: 'post.first_comment_failed', accountId: account.id, data: { post_id: postId, media_id: post.ig_media_id, permalink: post.permalink, error: message } });
      return;
    }
    throw err; // the job queue retries after 15 s, 30 s, 60 s, …
  }
});

/**
 * Set, change or remove the first comment of a post.
 * Scheduled posts: saved for when the post goes out. Published posts whose comment is missing or failed: posted now.
 */
export async function setFirstComment(id: string, text: string | null | undefined) {
  const [post] = await sql`SELECT * FROM scheduled_posts WHERE id = ${id} AND ${accountInWs('account_id')}`;
  if (!post) throw new HttpError(404, 'Post not found');
  const clean = cleanFirstComment(text, post.post_type);
  if (['scheduled', 'publishing', 'failed'].includes(post.status)) {
    if (post.status === 'publishing') throw new HttpError(409, 'The post is being published right now; try again in a minute');
    const [row] = await sql`UPDATE scheduled_posts SET first_comment = ${clean}, first_comment_status = NULL, first_comment_error = NULL, updated_at = now() WHERE id = ${id} RETURNING *`;
    return row!;
  }
  if (post.status === 'published') {
    if (post.first_comment_status === 'posted') throw new HttpError(409, 'The first comment is already on this post. Edit or delete it in the Instagram app.');
    const stuck = post.first_comment_status === 'pending' && Date.now() - new Date(post.updated_at).getTime() > 10 * 60_000;
    if (post.first_comment_status === 'pending' && !stuck) throw new HttpError(409, 'The first comment is being posted right now');
    if (!clean) {
      const [row] = await sql`UPDATE scheduled_posts SET first_comment = NULL, first_comment_status = NULL, first_comment_error = NULL, updated_at = now() WHERE id = ${id} RETURNING *`;
      return row!;
    }
    const [row] = await sql`UPDATE scheduled_posts SET first_comment = ${clean}, first_comment_status = 'pending', first_comment_error = NULL, updated_at = now()
      WHERE id = ${id} AND status = 'published' AND (first_comment_status IS NULL OR first_comment_status = 'failed' OR (first_comment_status = 'pending' AND updated_at < now() - interval '10 minutes')) RETURNING *`;
    if (!row) throw new HttpError(409, 'The first comment is being posted right now');
    await queueFirstComment(id);
    return row;
  }
  throw new HttpError(409, 'A cancelled post has no first comment');
}

export async function publishingLimit(accountId: string) {
  const a = await getAccount(accountId);
  try {
    return await clientFor(a).publishingLimit();
  } catch (err) {
    await handleGraphError(a, err);
    throw err;
  }
}
