import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { inWs, requireWs } from '../context.js';
import { getAccount } from './accounts.js';
import { AiError, complete, extractJson, resolveProvider } from './ai.js';

/**
 * Outlier post -> Reel script. Takes a competitor post that did far better than that page usually does and asks the
 * workspace's AI provider for hooks, a beat-by-beat Reel script, a caption and hashtags adapted to the user's own account.
 * The model only sees the caption and the numbers (Instagram's API does not give the video or its audio).
 */

export interface IdeaRow {
  id: string;
  workspace_id: string;
  account_id: string | null;
  competitor_post_id: string | null;
  status: string;
  user_notes: string;
  provider_id: string | null;
  model: string | null;
}

export const IDEA_STATUSES = ['generating', 'ready', 'planned', 'posted', 'archived', 'failed'] as const;

const generateInput = z.object({
  post_ids: z.array(z.string().uuid()).min(1).max(10),
  account_id: z.string().uuid().nullable().optional(),
  provider_id: z.string().uuid().nullable().optional(),
  model: z.string().trim().max(200).optional(),
  notes: z.string().max(2000).optional(),
});

export async function generateIdeas(raw: unknown, opts: { queue?: boolean } = {}) {
  const i = generateInput.parse(raw);
  const ws = requireWs();
  if (i.account_id) await getAccount(i.account_id);
  await resolveProvider(ws, i.provider_id ?? null); // fail early when no provider is set up
  const posts = await sql<{ id: string; username: string; permalink: string | null; caption: string | null; metric: string | null; outlier_score: string | null }[]>`
    SELECT p.id, c.username, p.permalink, p.caption, p.metric, p.outlier_score
    FROM competitor_posts p JOIN competitors c ON c.id = p.competitor_id JOIN competitor_niches n ON n.id = p.niche_id
    WHERE p.id = ANY(${i.post_ids}::uuid[]) AND n.workspace_id = ${ws}`;
  if (posts.length !== new Set(i.post_ids).size) throw new HttpError(404, 'Post not found');
  const created = [];
  for (const p of posts) {
    const [row] = await sql<IdeaRow[]>`
      INSERT INTO content_ideas (workspace_id, account_id, competitor_post_id, source_username, source_permalink, source_caption,
        source_metric, source_score, status, user_notes, provider_id, model)
      VALUES (${ws}, ${i.account_id ?? null}, ${p.id}, ${p.username}, ${p.permalink}, ${p.caption}, ${p.metric}, ${p.outlier_score},
        'generating', ${i.notes ?? ''}, ${i.provider_id ?? null}, ${i.model ?? null})
      RETURNING *`;
    if (opts.queue !== false) await enqueue('ideas.generate', { ideaId: row!.id }, { maxAttempts: 2 });
    created.push(row!);
  }
  return created;
}

export async function listIdeas(opts: { status?: string; accountId?: string; limit?: number } = {}) {
  return sql`
    SELECT i.*, a.username AS account_username, p.view_count AS source_views, p.like_count AS source_likes, p.comments_count AS source_comments,
      p.thumbnail_url AS source_thumbnail, p.media_type AS source_media_type
    FROM content_ideas i LEFT JOIN ig_accounts a ON a.id = i.account_id LEFT JOIN competitor_posts p ON p.id = i.competitor_post_id
    WHERE ${inWs('i.workspace_id')}
      AND (${opts.status ?? null}::text IS NULL OR i.status = ${opts.status ?? null})
      AND (${opts.accountId ?? null}::uuid IS NULL OR i.account_id = ${opts.accountId ?? null}::uuid)
    ORDER BY i.created_at DESC LIMIT ${Math.min(Math.max(opts.limit ?? 100, 1), 500)}`;
}

export async function getIdea(id: string) {
  const [r] = await sql`SELECT * FROM content_ideas WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!r) throw new HttpError(404, 'Script not found');
  return r;
}

const beat = z.object({ time: z.string().max(40).default(''), visual: z.string().max(600).default(''), on_screen_text: z.string().max(300).default(''), voiceover: z.string().max(800).default('') });
const ideaPatch = z.object({
  status: z.enum(['ready', 'planned', 'posted', 'archived']).optional(),
  title: z.string().max(200).optional(),
  hooks: z.array(z.string().max(300)).max(10).optional(),
  script: z.object({ length_seconds: z.number().int().min(1).max(600).optional(), beats: z.array(beat).max(30) }).optional(),
  caption: z.string().max(2200).optional(),
  hashtags: z.array(z.string().max(80)).max(30).optional(),
  cta: z.string().max(300).optional(),
  user_notes: z.string().max(2000).optional(),
  account_id: z.string().uuid().nullable().optional(),
});

export async function updateIdea(id: string, raw: unknown) {
  const cur = await getIdea(id);
  const i = ideaPatch.parse(raw);
  if (i.account_id) await getAccount(i.account_id);
  const [r] = await sql`
    UPDATE content_ideas SET
      status = ${i.status ?? cur.status}, title = ${i.title ?? cur.title}, hooks = ${sql.json((i.hooks ?? cur.hooks) as any)},
      script = ${sql.json((i.script ?? cur.script) as any)}, caption = ${i.caption ?? cur.caption},
      hashtags = ${i.hashtags ? i.hashtags.map(cleanTag).filter(Boolean) : cur.hashtags}, cta = ${i.cta ?? cur.cta},
      user_notes = ${i.user_notes ?? cur.user_notes}, account_id = ${i.account_id === undefined ? cur.account_id : i.account_id}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  return r;
}

export async function deleteIdea(id: string) {
  await getIdea(id);
  await sql`DELETE FROM content_ideas WHERE id = ${id}`;
  return { ok: true };
}

export async function regenerateIdea(id: string, raw: { notes?: string; provider_id?: string | null; model?: string } = {}) {
  const cur = await getIdea(id);
  if (cur.status === 'generating') throw new HttpError(409, 'Already writing this script');
  if (!cur.competitor_post_id) throw new HttpError(409, 'The competitor post of this script was deleted');
  if (raw.provider_id) await resolveProvider(cur.workspace_id, raw.provider_id);
  await sql`UPDATE content_ideas SET status = 'generating', error = NULL,
    user_notes = ${raw.notes ?? cur.user_notes}, provider_id = ${raw.provider_id === undefined ? cur.provider_id : raw.provider_id},
    model = ${raw.model === undefined ? cur.model : raw.model || null}, updated_at = now() WHERE id = ${id}`;
  await enqueue('ideas.generate', { ideaId: id }, { maxAttempts: 2 });
  return getIdea(id);
}

function cleanTag(t: string) {
  return String(t ?? '').trim().replace(/^#+/, '').replace(/\s+/g, '').slice(0, 80);
}

export function buildScriptPrompt(post: any, account: { username: string; brand_notes?: string } | null, notes: string) {
  const system = `You are a short-form video strategist who turns proven Instagram posts into original Reel scripts.
You get a competitor post that performed far above that page's normal results. You only have its caption and numbers, not the video.
Work out the idea behind its success (topic, angle, promise, emotion, format) and write an ORIGINAL Reel for the user's account built on that idea.
Never copy the competitor's sentences. Keep claims honest and general unless the user's notes give facts.
Answer with JSON only, no other text:
{"title": "working title", "why_it_worked": "2-3 sentences", "hooks": ["5 different opening lines, each under 15 words"],
 "script": {"length_seconds": 30, "beats": [{"time": "0-3s", "visual": "what is on screen", "on_screen_text": "text overlay", "voiceover": "spoken words or empty"}]},
 "caption": "Instagram caption with a hook first line and a call to action", "hashtags": ["5 to 12 relevant hashtags without #"], "cta": "the call to action"}`;
  const metric = post.metric === 'views' ? `${post.view_count ?? '?'} views` : `${post.engagement ?? '?'} likes+comments`;
  const user = `Competitor post (@${post.username}, ${post.followers_count ?? '?'} followers):
- type: ${post.product_type || post.media_type || 'unknown'}
- posted: ${post.posted_at ? new Date(post.posted_at).toISOString().slice(0, 10) : 'unknown'}
- results: ${metric}, ${post.like_count ?? '?'} likes, ${post.comments_count ?? '?'} comments; ${post.outlier_score ? Number(post.outlier_score).toFixed(1) + 'x' : 'well above'} this page's median
- hashtags: ${(post.hashtags ?? []).join(' ') || 'none'}
- caption:
"""
${String(post.caption ?? '(no caption)').slice(0, 3000)}
"""

The user's account: ${account ? '@' + account.username : 'not chosen'}
${account?.brand_notes?.trim() ? `About the account (audience, style, what they sell):\n${account.brand_notes.trim()}\n` : ''}${notes.trim() ? `Extra notes from the user:\n${notes.trim()}\n` : ''}
Write the JSON now.`;
  return { system, user };
}

function cleanResult(j: any) {
  const hooks = Array.isArray(j?.hooks) ? j.hooks.map((h: any) => String(h ?? '').trim()).filter(Boolean).slice(0, 10) : [];
  const beats = Array.isArray(j?.script?.beats)
    ? j.script.beats.slice(0, 30).map((b: any) => ({
        time: String(b?.time ?? '').slice(0, 40),
        visual: String(b?.visual ?? '').slice(0, 600),
        on_screen_text: String(b?.on_screen_text ?? b?.text ?? '').slice(0, 300),
        voiceover: String(b?.voiceover ?? b?.vo ?? '').slice(0, 800),
      }))
    : [];
  const len = Number(j?.script?.length_seconds);
  return {
    title: String(j?.title ?? '').trim().slice(0, 200),
    why_it_worked: String(j?.why_it_worked ?? '').trim().slice(0, 1500),
    hooks,
    script: { length_seconds: Number.isFinite(len) && len > 0 ? Math.round(len) : null, beats },
    caption: String(j?.caption ?? '').trim().slice(0, 2200),
    hashtags: (Array.isArray(j?.hashtags) ? j.hashtags : String(j?.hashtags ?? '').split(/[\s,]+/)).map(cleanTag).filter(Boolean).slice(0, 30),
    cta: String(j?.cta ?? '').trim().slice(0, 300),
  };
}

export async function runIdea(ideaId: string) {
  const [idea] = await sql<IdeaRow[]>`SELECT * FROM content_ideas WHERE id = ${ideaId}`;
  if (!idea || idea.status !== 'generating') return;
  try {
    const [post] = await sql`
      SELECT p.*, c.username, c.followers_count FROM competitor_posts p JOIN competitors c ON c.id = p.competitor_id
      WHERE p.id = ${idea.competitor_post_id}`;
    if (!post) throw new AiError('The competitor post was deleted');
    const [account] = idea.account_id ? await sql<{ username: string; brand_notes: string }[]>`SELECT username, brand_notes FROM ig_accounts WHERE id = ${idea.account_id}` : [];
    const provider = await resolveProvider(idea.workspace_id, idea.provider_id);
    const { system, user } = buildScriptPrompt(post, account ?? null, idea.user_notes ?? '');
    const r = await complete(provider, { model: idea.model || provider.default_model, system, messages: [{ role: 'user', content: user }], maxTokens: 3000, timeoutMs: 150_000, purpose: 'script' });
    const j = extractJson(r.text);
    if (!j) throw new AiError('The model did not answer in the expected format. Try again or pick another model.');
    const c = cleanResult(j);
    if (!c.hooks.length && !c.script.beats.length) throw new AiError('The model answered without hooks or a script. Try again or pick another model.');
    await sql`
      UPDATE content_ideas SET status = 'ready', title = ${c.title || 'Reel idea'}, why_it_worked = ${c.why_it_worked}, hooks = ${sql.json(c.hooks)},
        script = ${sql.json(c.script as any)}, caption = ${c.caption}, hashtags = ${c.hashtags}, cta = ${c.cta}, model = ${r.model},
        provider_id = ${provider.id}, error = NULL, updated_at = now()
      WHERE id = ${ideaId}`;
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 500);
    await sql`UPDATE content_ideas SET status = 'failed', error = ${msg}, updated_at = now() WHERE id = ${ideaId}`;
    if (!(err instanceof AiError) && !(err instanceof HttpError)) throw err;
  }
}

registerJob('ideas.generate', async ({ ideaId }) => {
  await runIdea(ideaId);
});

/** Generate and wait (for MCP): returns the finished script or its error. */
export async function generateAndWait(raw: unknown, timeoutMs = 170_000) {
  // run now in this request instead of the worker
  const rows = await generateIdeas(raw, { queue: false });
  const ids = rows.map((r) => r.id);
  await Promise.all(ids.map((id) => Promise.race([runIdea(id), new Promise((r) => setTimeout(r, timeoutMs))])));
  return sql`SELECT * FROM content_ideas WHERE id = ANY(${ids}::uuid[]) ORDER BY created_at`;
}
