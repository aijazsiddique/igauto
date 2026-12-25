import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { inWs, requireWs } from '../context.js';
import { IgAccountRow, getAccount } from './accounts.js';
import { ContactRow, addTag, contactTags, getContact, inWindow } from './contacts.js';
import { sendMessageData } from './messaging.js';
import { emit } from './events.js';
import { AiError, ChatMessage, complete, extractJson, resolveProvider } from './ai.js';

/**
 * AI DM assistant: answers direct messages from the account owner's own knowledge (FAQ, product notes),
 * hands the conversation to a person when it is unsure or asked to, and only ever replies inside the
 * 24-hour window (it answers people who just wrote, so it always is).
 */

export interface AgentRow {
  id: string;
  workspace_id: string;
  account_id: string | null;
  name: string;
  active: boolean;
  provider_id: string | null;
  model: string;
  instructions: string;
  knowledge: string;
  handoff_keywords: string[];
  handoff_message: string;
  handoff_tag: string;
  pause_minutes: number;
  max_replies_per_day: number;
  reply_delay_seconds: number;
  history_messages: number;
  max_tokens: number;
  temperature: string | number | null;
  created_at: Date;
  updated_at: Date;
}

export const agentInput = z.object({
  account_id: z.string().uuid().nullable().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  active: z.boolean().optional(),
  provider_id: z.string().uuid().nullable().optional(),
  model: z.string().trim().max(200).optional(),
  instructions: z.string().max(8000).optional(),
  knowledge: z.string().max(60000).optional(),
  handoff_keywords: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  handoff_message: z.string().max(1000).optional(),
  handoff_tag: z.string().trim().max(64).optional(),
  pause_minutes: z.number().int().min(0).max(43200).optional(),
  max_replies_per_day: z.number().int().min(1).max(500).optional(),
  reply_delay_seconds: z.number().int().min(0).max(120).optional(),
  history_messages: z.number().int().min(1).max(40).optional(),
  max_tokens: z.number().int().min(64).max(8000).optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
});
export type AgentInput = z.infer<typeof agentInput>;

export async function listAgents() {
  return sql`
    SELECT g.*, a.username AS account_username, p.name AS provider_name,
      (SELECT count(*)::int FROM events e WHERE e.type = 'ai.replied' AND (e.data->>'agent_id') = g.id::text AND e.created_at > now() - interval '7 days') AS replies_7d,
      (SELECT count(*)::int FROM events e WHERE e.type = 'ai.handoff' AND (e.data->>'agent_id') = g.id::text AND e.created_at > now() - interval '7 days') AS handoffs_7d
    FROM ai_agents g LEFT JOIN ig_accounts a ON a.id = g.account_id LEFT JOIN ai_providers p ON p.id = g.provider_id
    WHERE ${inWs('g.workspace_id')} ORDER BY g.account_id NULLS FIRST, g.created_at`;
}

export async function getAgent(id: string): Promise<AgentRow> {
  const [g] = await sql<AgentRow[]>`SELECT * FROM ai_agents WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!g) throw new HttpError(404, 'AI assistant not found');
  return g;
}

async function checkRefs(i: AgentInput, ws: string) {
  if (i.account_id) await getAccount(i.account_id);
  if (i.provider_id) {
    const p = await sql`SELECT 1 FROM ai_providers WHERE id = ${i.provider_id} AND workspace_id = ${ws}`;
    if (!p.length) throw new HttpError(400, 'AI provider not found');
  }
}

function checkActivation(a: { active: boolean; provider_id: string | null; knowledge: string; instructions: string }, providerCount: number) {
  if (!a.active) return;
  if (!a.provider_id && providerCount === 0) throw new HttpError(400, 'Add an AI provider in Settings > AI providers before turning the assistant on');
  if (!a.knowledge.trim() && !a.instructions.trim()) throw new HttpError(400, 'Add some knowledge (FAQ, products, prices) before turning the assistant on');
}

async function providerCount(ws: string) {
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_providers WHERE workspace_id = ${ws}`;
  return n;
}

export async function createAgent(raw: unknown) {
  const i = agentInput.parse(raw);
  const ws = requireWs();
  await checkRefs(i, ws);
  checkActivation({ active: !!i.active, provider_id: i.provider_id ?? null, knowledge: i.knowledge ?? '', instructions: i.instructions ?? '' }, await providerCount(ws));
  try {
    const [g] = await sql<AgentRow[]>`
      INSERT INTO ai_agents (workspace_id, account_id, name, active, provider_id, model, instructions, knowledge, handoff_keywords,
        handoff_message, handoff_tag, pause_minutes, max_replies_per_day, reply_delay_seconds, history_messages, max_tokens, temperature)
      VALUES (${ws}, ${i.account_id ?? null}, ${i.name ?? 'AI assistant'}, ${i.active ?? false}, ${i.provider_id ?? null}, ${i.model ?? ''},
        ${i.instructions ?? ''}, ${i.knowledge ?? ''}, ${i.handoff_keywords ?? ['human', 'agent', 'real person']},
        ${i.handoff_message ?? ''}, ${i.handoff_tag ?? 'needs-human'}, ${i.pause_minutes ?? 720}, ${i.max_replies_per_day ?? 20},
        ${i.reply_delay_seconds ?? 6}, ${i.history_messages ?? 12}, ${i.max_tokens ?? 800}, ${i.temperature ?? null})
      RETURNING *`;
    return g!;
  } catch (err: any) {
    if (err?.code === '23505') throw new HttpError(409, i.account_id ? 'This account already has an AI assistant' : 'There is already an AI assistant for all accounts');
    throw err;
  }
}

export async function updateAgent(id: string, raw: unknown) {
  const cur = await getAgent(id);
  const i = agentInput.parse(raw);
  await checkRefs(i, cur.workspace_id);
  const m = { ...cur, ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) } as AgentRow;
  checkActivation(m, await providerCount(cur.workspace_id));
  try {
    const [g] = await sql<AgentRow[]>`
      UPDATE ai_agents SET account_id = ${m.account_id}, name = ${m.name}, active = ${m.active}, provider_id = ${m.provider_id},
        model = ${m.model}, instructions = ${m.instructions}, knowledge = ${m.knowledge}, handoff_keywords = ${m.handoff_keywords},
        handoff_message = ${m.handoff_message}, handoff_tag = ${m.handoff_tag}, pause_minutes = ${m.pause_minutes},
        max_replies_per_day = ${m.max_replies_per_day}, reply_delay_seconds = ${m.reply_delay_seconds},
        history_messages = ${m.history_messages}, max_tokens = ${m.max_tokens}, temperature = ${m.temperature === null ? null : Number(m.temperature)},
        updated_at = now()
      WHERE id = ${id} RETURNING *`;
    return g!;
  } catch (err: any) {
    if (err?.code === '23505') throw new HttpError(409, 'That account already has an AI assistant');
    throw err;
  }
}

export async function deleteAgent(id: string) {
  await getAgent(id);
  await sql`DELETE FROM ai_agents WHERE id = ${id}`;
  return { ok: true };
}

/** The active assistant for an account: its own one first, else the workspace-wide one. */
export async function agentForAccount(account: Pick<IgAccountRow, 'id' | 'workspace_id'>): Promise<AgentRow | null> {
  const [g] = await sql<AgentRow[]>`
    SELECT * FROM ai_agents WHERE active AND workspace_id = ${account.workspace_id}
      AND (account_id = ${account.id} OR account_id IS NULL)
    ORDER BY (account_id IS NULL) LIMIT 1`;
  return g ?? null;
}

// ---------------------------------------------------------------- prompting

export function systemPrompt(agent: Pick<AgentRow, 'instructions' | 'knowledge'>, account: Pick<IgAccountRow, 'username' | 'name'>, contact?: { name?: string | null; username?: string | null; fields?: Record<string, unknown>; tags?: string[] }) {
  const who = contact
    ? `\n\nThe person you are talking to: ${[contact.name, contact.username ? '@' + contact.username : ''].filter(Boolean).join(' ') || 'unknown'}${contact.tags?.length ? `; tags: ${contact.tags.join(', ')}` : ''}${contact.fields && Object.keys(contact.fields).length ? `; saved details: ${JSON.stringify(contact.fields).slice(0, 600)}` : ''}.`
    : '';
  return `You answer Instagram direct messages for the Instagram account @${account.username}${account.name ? ` (${account.name})` : ''}. Today is ${new Date().toISOString().slice(0, 10)}.

How to answer:
- Use only the knowledge below and the conversation. Never invent prices, links, dates, stock, discounts or promises.
- Write like a friendly person in a DM: short (at most about 500 characters), plain text, no markdown, no headings. Answer in the language the person writes in.
- Give links only when they appear in the knowledge, exactly as written there.
- Set "handoff" to true when the knowledge does not answer the question, when the person asks for a human, is upset, wants a refund or to complain, or the topic is personal, medical, legal or about money owed. When you hand off, "reply" may be empty.

The account owner's instructions:
${agent.instructions.trim() || '(none)'}

<knowledge>
${agent.knowledge.trim() || '(empty)'}
</knowledge>${who}

Answer with JSON only, no other text: {"reply": "message to send", "handoff": false, "reason": "short note for the owner"}`;
}

export interface Decision {
  reply: string;
  handoff: boolean;
  reason: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
}

export function parseDecision(text: string): { reply: string; handoff: boolean; reason: string } {
  const j = extractJson(text);
  if (j && typeof j === 'object' && ('reply' in j || 'handoff' in j)) {
    return {
      reply: typeof j.reply === 'string' ? j.reply.trim() : '',
      handoff: j.handoff === true || j.handoff === 'true',
      reason: typeof j.reason === 'string' ? j.reason.slice(0, 300) : '',
    };
  }
  // Model ignored the format: use the text as the reply unless it is empty or looks like JSON we could not read
  const t = text.trim();
  if (!t || t.startsWith('{')) return { reply: '', handoff: true, reason: 'The model answered in an unexpected format' };
  return { reply: t, handoff: false, reason: '' };
}

export async function decide(agent: AgentRow, account: Pick<IgAccountRow, 'username' | 'name' | 'workspace_id'>, history: ChatMessage[], contact?: Parameters<typeof systemPrompt>[2], purpose = 'dm_reply'): Promise<Decision> {
  const provider = await resolveProvider(account.workspace_id, agent.provider_id);
  const r = await complete(provider, {
    model: agent.model || provider.default_model,
    system: systemPrompt(agent, account, contact),
    messages: history,
    maxTokens: agent.max_tokens,
    temperature: agent.temperature === null ? null : Number(agent.temperature),
    purpose,
  });
  const d = parseDecision(r.text);
  return { ...d, model: r.model, input_tokens: r.inputTokens, output_tokens: r.outputTokens };
}

export function matchesHandoffKeyword(text: string, keywords: string[]): string | null {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  for (const k of keywords) {
    const kw = k.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (kw && t.includes(` ${kw} `)) return k;
  }
  return null;
}

/** Split a long answer into Instagram-sized messages (max 1000 characters each, at most 3). */
export function splitReply(text: string, max = 950): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max && parts.length < 2) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf('. ', max) + 1;
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest.length > 1000 ? rest.slice(0, 999) + '…' : rest);
  return parts.filter(Boolean);
}

/** Recent conversation as chat messages (oldest first), text only. */
async function conversation(contactId: string, n: number): Promise<{ history: ChatMessage[]; lastDirection: string | null; lastInboundText: string }> {
  const rows = await sql<{ direction: string; text: string | null; kind: string }[]>`
    SELECT direction, text, kind FROM messages WHERE contact_id = ${contactId} AND status <> 'failed' AND kind <> 'reaction'
    ORDER BY created_at DESC LIMIT ${n}`;
  const lastDirection = rows[0]?.direction ?? null;
  const inbound: string[] = [];
  for (const r of rows) {
    if (r.direction !== 'in') break;
    if (r.text) inbound.unshift(r.text);
  }
  const history = rows
    .reverse()
    .filter((r) => r.text)
    .map((r) => ({ role: (r.direction === 'in' ? 'user' : 'assistant') as ChatMessage['role'], content: r.text! }));
  return { history, lastDirection, lastInboundText: inbound.join('\n') };
}

async function handOff(agent: AgentRow, account: IgAccountRow, contact: ContactRow, reason: string) {
  if (agent.handoff_message.trim()) {
    for (const t of splitReply(agent.handoff_message)) {
      await sendMessageData(account, contact, { text: t }, { source: 'ai' });
    }
  }
  if (agent.handoff_tag.trim()) await addTag(contact, agent.handoff_tag.trim());
  if (agent.pause_minutes > 0) {
    await sql`UPDATE contacts SET automation_paused_until = now() + ${agent.pause_minutes + ' minutes'}::interval, updated_at = now() WHERE id = ${contact.id}`;
  }
  await emit({ type: 'ai.handoff', accountId: account.id, contactId: contact.id, data: { agent_id: agent.id, reason, username: contact.username } });
}

/** Called for every inbound text that no flow or keyword automation handled. Returns true if the assistant takes it. */
export async function maybeQueueReply(account: IgAccountRow, contact: ContactRow): Promise<boolean> {
  const agent = await agentForAccount(account);
  if (!agent) return false;
  await enqueue('ai.reply', { contactId: contact.id }, { delayMs: agent.reply_delay_seconds * 1000, maxAttempts: 2, dedupeKey: `ai.reply:${contact.id}` });
  return true;
}

export async function runReply(contactId: string): Promise<string> {
  const contact = await getContact(contactId).catch(() => null);
  if (!contact) return 'contact gone';
  const account = await getAccount(contact.account_id);
  const agent = await agentForAccount(account);
  if (!agent) return 'no active assistant';
  if (!account.automation_enabled) return 'automations off for the account';
  if (contact.automation_paused_until && new Date(contact.automation_paused_until).getTime() > Date.now()) return 'paused for this person';
  if (!inWindow(contact)) return 'outside the 24h window';
  // A flow now waits for this person's typed answer: let the flow have it
  const waiting = await sql`SELECT 1 FROM flow_runs WHERE contact_id = ${contact.id} AND status = 'waiting_input' LIMIT 1`;
  if (waiting.length) return 'a flow is waiting for input';
  const { history, lastDirection, lastInboundText } = await conversation(contact.id, Math.max(agent.history_messages, 1));
  if (lastDirection !== 'in' || !lastInboundText) return 'already answered';
  const [{ n }] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM events WHERE contact_id = ${contact.id} AND type = 'ai.replied' AND created_at > now() - interval '24 hours'`;
  if (n >= agent.max_replies_per_day) {
    await handOff(agent, account, contact, `Reached ${agent.max_replies_per_day} AI replies in 24 hours`);
    return 'daily limit reached, handed off';
  }
  const kw = matchesHandoffKeyword(lastInboundText, agent.handoff_keywords);
  if (kw) {
    await handOff(agent, account, contact, `Asked for a person ("${kw}")`);
    return 'handed off (keyword)';
  }
  const tags = (await contactTags(contact.id)).map((t) => t.name);
  let d: Decision;
  try {
    d = await decide(agent, account, history, { name: contact.name, username: contact.username, fields: contact.custom_fields, tags });
  } catch (err: any) {
    if (err instanceof AiError || err instanceof HttpError) {
      await emit({ type: 'ai.failed', accountId: account.id, contactId: contact.id, data: { agent_id: agent.id, error: err.message } });
      logger.warn({ err: err.message, contact: contact.id }, 'AI reply failed');
      return `failed: ${err.message}`;
    }
    throw err;
  }
  if (d.handoff || !d.reply) {
    if (d.reply) for (const t of splitReply(d.reply)) await sendMessageData(account, await getContact(contact.id), { text: t }, { source: 'ai' });
    await handOff(agent, account, await getContact(contact.id), d.reason || 'The assistant was not sure');
    return 'handed off';
  }
  for (const t of splitReply(d.reply)) await sendMessageData(account, await getContact(contact.id), { text: t }, { source: 'ai' });
  await emit({ type: 'ai.replied', accountId: account.id, contactId: contact.id, data: { agent_id: agent.id, text: d.reply, model: d.model } });
  return 'replied';
}

registerJob('ai.reply', async ({ contactId }) => {
  await runReply(contactId);
});

/** Try an assistant (saved, or with unsaved changes) on a made-up conversation. Nothing is sent to Instagram. */
export async function testAgent(input: { agent_id?: string; overrides?: unknown; messages: { role: 'user' | 'assistant'; text: string }[] }) {
  const ws = requireWs();
  const base: AgentRow = input.agent_id
    ? await getAgent(input.agent_id)
    : ({ instructions: '', knowledge: '', provider_id: null, model: '', max_tokens: 800, temperature: null, handoff_keywords: ['human', 'agent', 'real person'], account_id: null } as unknown as AgentRow);
  const o = agentInput.parse(input.overrides ?? {});
  const agent = { ...base, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) } as AgentRow;
  if (agent.provider_id) await checkRefs({ provider_id: agent.provider_id }, ws);
  const account = agent.account_id
    ? await getAccount(agent.account_id)
    : ((await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE workspace_id = ${ws} ORDER BY created_at LIMIT 1`)[0] ?? ({ username: 'your_account', name: null } as IgAccountRow));
  const history = (input.messages ?? []).slice(-40).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.text ?? '').slice(0, 2000) })) as ChatMessage[];
  const last = [...history].reverse().find((m) => m.role === 'user');
  if (!last) throw new HttpError(400, 'Write a test message first');
  const kw = matchesHandoffKeyword(last.content, agent.handoff_keywords ?? []);
  if (kw) return { reply: agent.handoff_message ?? '', handoff: true, reason: `Asked for a person ("${kw}")`, model: null, input_tokens: 0, output_tokens: 0 };
  try {
    return await decide(agent, { ...account, workspace_id: ws }, history, { name: 'Test person', username: 'test_person', tags: [], fields: {} }, 'dm_test');
  } catch (err: any) {
    if (err instanceof AiError) throw new HttpError(502, err.message);
    throw err;
  }
}
