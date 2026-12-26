import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { requireWs } from '../context.js';
import { AiError, complete, extractJson, resolveProvider } from './ai.js';
import { getPinterestAccount } from './pinterest.js';
import { latestKeywordStats } from './pinterestTrends.js';

/**
 * AI Pin writer: turns a trending keyword, a Reel script from igauto, or the user's own notes into
 * Pinterest-ready titles, descriptions and alt text, and suggests which board to use (or new boards to create).
 * Uses the workspace's AI provider (OpenRouter, OpenAI, Claude or a compatible API).
 */

export const writeInput = z.object({
  account_id: z.string().uuid().nullable().optional(),
  keywords: z.array(z.string().trim().min(1).max(100)).max(10).default([]),
  idea_id: z.string().uuid().nullable().optional(),
  topic: z.string().max(3000).optional(),
  link: z.string().url().max(2048).nullable().optional().or(z.literal('')),
  media_type: z.enum(['image', 'carousel', 'video']).optional(),
  count: z.number().int().min(1).max(5).default(3),
  notes: z.string().max(2000).optional(),
  language: z.string().max(40).optional(),
  provider_id: z.string().uuid().nullable().optional(),
  model: z.string().trim().max(200).optional(),
});

export interface PinCopy {
  title: string;
  description: string;
  alt_text: string;
  keywords: string[];
  board: { board_id: string | null; name: string; is_new: boolean; reason: string };
  image_idea: string;
}

function clip(s: any, max: number) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function buildPinPrompt(ctx: {
  keywords: string[];
  keywordStats: any[];
  idea: any | null;
  topic: string;
  link: string;
  mediaType: string;
  count: number;
  notes: string;
  language: string;
  account: { username: string; brand_notes: string } | null;
  boards: { board_id: string; name: string; description: string | null }[];
}) {
  const system = `You are a Pinterest SEO copywriter. Pinterest is a visual search engine: people search for ideas and plans, so Pins win with clear,
keyword-rich titles and descriptions written in natural sentences (no keyword stuffing, at most 2 or 3 hashtags or none).
Rules:
- title: up to 100 characters, put the main keyword near the start, make it specific and useful (a promise, a number, a "how to", a season).
- description: 250 to 500 characters (never more than 800), first sentence repeats the main keyword naturally, then what the reader gets,
  then a soft call to action that fits the link (for example "Save this for later" or "Get the free template").
- alt_text: up to 500 characters, describes what the image shows for people using screen readers. Do not stuff keywords.
- keywords: 3 to 8 search phrases this Pin should rank for.
- board: choose the best existing board by its id when one fits; otherwise propose a new, searchable board name (2 to 5 words).
- image_idea: one sentence describing the vertical 2:3 image or video cover that would fit (text overlay included).
- Each variant must take a different angle. Keep claims honest; do not invent statistics, prices or results.
Answer with JSON only, no other text:
{"variants":[{"title":"","description":"","alt_text":"","keywords":[""],"board":{"board_id":"existing id or null","name":"board name","reason":"short"},"image_idea":""}],
 "board_ideas":[{"name":"","description":"up to 200 characters"}]}`;
  const parts: string[] = [];
  parts.push(`Write ${ctx.count} variant${ctx.count > 1 ? 's' : ''} of Pin copy${ctx.language ? ` in ${ctx.language}` : ''}.`);
  if (ctx.keywords.length) parts.push(`Target keyword(s): ${ctx.keywords.join(', ')}`);
  for (const s of ctx.keywordStats) {
    parts.push(
      `Pinterest Trends for "${s.keyword}" (${s.region}, ${s.date}): rank ${s.rank} in "${s.trend_type}" trends, search growth week ${s.pct_growth_wow ?? '?'}%, month ${s.pct_growth_mom ?? '?'}%, year ${s.pct_growth_yoy ?? '?'}%.`,
    );
  }
  if (ctx.idea) {
    const beats = (ctx.idea.script?.beats ?? []).slice(0, 12).map((b: any) => `- ${b.time}: ${b.on_screen_text || b.voiceover || b.visual}`).join('\n');
    parts.push(`Source: a Reel script the user already has. Turn the same idea into a Pin (do not mention Reels or Instagram).
Title: ${ctx.idea.title ?? ''}
Hooks: ${(ctx.idea.hooks ?? []).slice(0, 5).join(' | ')}
Script beats:
${beats}
Caption: ${clip(ctx.idea.caption, 1500)}`);
  }
  if (ctx.topic) parts.push(`What the Pin is about:\n${ctx.topic}`);
  parts.push(`Pin format: ${ctx.mediaType === 'video' ? 'video Pin' : ctx.mediaType === 'carousel' ? 'carousel Pin (2 to 5 images)' : 'image Pin'}`);
  if (ctx.link) parts.push(`The Pin links to: ${ctx.link}`);
  if (ctx.account) parts.push(`Pinterest account: @${ctx.account.username}${ctx.account.brand_notes.trim() ? `\nAbout the account (audience, style, what they sell):\n${ctx.account.brand_notes.trim()}` : ''}`);
  parts.push(
    ctx.boards.length
      ? `Existing boards (id: name):\n${ctx.boards.slice(0, 60).map((b) => `${b.board_id}: ${b.name}${b.description ? ` (${clip(b.description, 80)})` : ''}`).join('\n')}`
      : 'The account has no boards yet: propose new board names.',
  );
  if (ctx.notes) parts.push(`Extra notes from the user:\n${ctx.notes}`);
  parts.push('Write the JSON now.');
  return { system, user: parts.join('\n\n') };
}

export function cleanPinCopy(j: any, boards: { board_id: string; name: string }[], count: number) {
  const byId = new Map(boards.map((b) => [b.board_id, b]));
  const byName = new Map(boards.map((b) => [b.name.toLowerCase(), b]));
  const variants: PinCopy[] = (Array.isArray(j?.variants) ? j.variants : [])
    .slice(0, count)
    .map((v: any) => {
      const bid = v?.board?.board_id ? String(v.board.board_id) : '';
      const bname = clip(v?.board?.name, 180);
      const existing = byId.get(bid) ?? (bname ? byName.get(bname.toLowerCase()) : undefined);
      return {
        title: clip(v?.title, 100),
        description: String(v?.description ?? '').trim().slice(0, 800),
        alt_text: clip(v?.alt_text, 500),
        keywords: (Array.isArray(v?.keywords) ? v.keywords : String(v?.keywords ?? '').split(','))
          .map((k: any) => clip(k, 100).replace(/^#/, ''))
          .filter(Boolean)
          .slice(0, 10),
        board: existing
          ? { board_id: existing.board_id, name: existing.name, is_new: false, reason: clip(v?.board?.reason, 200) }
          : { board_id: null, name: bname || 'New board', is_new: true, reason: clip(v?.board?.reason, 200) },
        image_idea: clip(v?.image_idea, 400),
      };
    })
    .filter((v: PinCopy) => v.title || v.description);
  const boardIdeas = (Array.isArray(j?.board_ideas) ? j.board_ideas : [])
    .map((b: any) => ({ name: clip(b?.name, 180), description: clip(b?.description, 300) }))
    .filter((b: any) => b.name && !byName.has(b.name.toLowerCase()))
    .slice(0, 6);
  return { variants, board_ideas: boardIdeas };
}

export async function writePinCopy(raw: unknown) {
  const p = writeInput.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid request', p.error.issues.slice(0, 10));
  const i = p.data;
  const ws = requireWs();
  let idea: any = null;
  if (i.idea_id) {
    [idea] = await sql`SELECT * FROM content_ideas WHERE id = ${i.idea_id} AND workspace_id = ${ws}`;
    if (!idea) throw new HttpError(404, 'Reel script not found');
    if (idea.status === 'generating' || idea.status === 'failed') throw new HttpError(400, 'That Reel script is not ready');
  }
  if (!i.keywords.length && !idea && !i.topic?.trim()) throw new HttpError(400, 'Give a keyword, a Reel script or a topic to write about');
  const account = i.account_id ? await getPinterestAccount(i.account_id) : null;
  const boards = account
    ? await sql<{ board_id: string; name: string; description: string | null }[]>`SELECT board_id, name, description FROM pinterest_boards WHERE account_id = ${account.id} ORDER BY name`
    : [];
  const keywordStats = [];
  for (const k of i.keywords.slice(0, 5)) {
    const s = await latestKeywordStats(ws, k);
    if (s) keywordStats.push(s);
  }
  const provider = await resolveProvider(ws, i.provider_id ?? null);
  const { system, user } = buildPinPrompt({
    keywords: i.keywords,
    keywordStats,
    idea,
    topic: i.topic?.trim() ?? '',
    link: i.link || '',
    mediaType: i.media_type ?? 'image',
    count: i.count,
    notes: i.notes?.trim() ?? '',
    language: i.language?.trim() ?? '',
    account: account ? { username: account.username, brand_notes: account.brand_notes ?? '' } : null,
    boards,
  });
  let r;
  try {
    r = await complete(provider, { model: i.model || provider.default_model, system, messages: [{ role: 'user', content: user }], maxTokens: 2500, timeoutMs: 120_000, purpose: 'pin_copy' });
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  const j = extractJson(r.text);
  if (!j) throw new HttpError(502, 'The model did not answer in the expected format. Try again or pick another model.');
  const out = cleanPinCopy(j, boards, i.count);
  if (!out.variants.length) throw new HttpError(502, 'The model answered without any Pin copy. Try again or pick another model.');
  return { ...out, model: r.model, provider: provider.name, keyword_stats: keywordStats.map(({ time_series: _t, ...s }: any) => s) };
}

export { AiError };
