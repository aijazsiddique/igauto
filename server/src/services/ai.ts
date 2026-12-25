import { z } from 'zod';
import { sql } from '../db.js';
import { decrypt, encrypt } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { assertPublicUrl } from '../util/net.js';
import { inWs, requireWs } from '../context.js';
import { logger } from '../logger.js';

/**
 * AI providers. Two wire formats cover everything:
 * - OpenAI Chat Completions: OpenAI, OpenRouter and any OpenAI-compatible server (Groq, DeepSeek, Together, Mistral, Ollama, LM Studio...)
 * - Anthropic Messages: Claude and any Anthropic-compatible server
 * The model is never hard-coded: it is picked per provider (and per feature) from the provider's own model list or typed in.
 */

export const PROVIDER_KINDS = ['openai', 'openrouter', 'anthropic', 'openai_compatible', 'anthropic_compatible'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const DEFAULT_BASE: Record<ProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  anthropic: 'https://api.anthropic.com',
  openai_compatible: '',
  anthropic_compatible: '',
};

export function wireFormat(kind: ProviderKind): 'openai' | 'anthropic' {
  return kind === 'anthropic' || kind === 'anthropic_compatible' ? 'anthropic' : 'openai';
}

export interface ProviderRow {
  id: string;
  workspace_id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  api_key_enc: string | null;
  default_model: string;
  is_default: boolean;
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  created_at: Date;
}

export function publicProvider(p: ProviderRow) {
  const { api_key_enc, ...rest } = p;
  let hint: string | null = null;
  if (api_key_enc) {
    try {
      const k = decrypt(api_key_enc);
      hint = k.length > 8 ? `${k.slice(0, 4)}…${k.slice(-4)}` : '••••';
    } catch {
      hint = '••••';
    }
  }
  return { ...rest, has_key: !!api_key_enc, key_hint: hint };
}

const providerInput = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(PROVIDER_KINDS),
  base_url: z.string().trim().max(300).optional(),
  api_key: z.string().trim().max(500).nullable().optional(),
  default_model: z.string().trim().max(200).optional(),
  is_default: z.boolean().optional(),
});

function normalizeBase(kind: ProviderKind, raw: string | undefined): string {
  const base = (raw || DEFAULT_BASE[kind]).trim().replace(/\/+$/, '');
  if (!base) throw new HttpError(400, 'Base URL is required for a compatible API (for example https://api.groq.com/openai/v1)');
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new HttpError(400, 'Base URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'Base URL must start with https://');
  // Users sometimes paste the full endpoint; keep only the base
  return base.replace(/\/(chat\/completions|messages)$/, '').replace(/\/v1\/messages$/, '');
}

async function checkReachable(base: string) {
  try {
    await assertPublicUrl(base);
  } catch (err: any) {
    throw new HttpError(400, `Base URL: ${err.message}`);
  }
}

export async function listProviders() {
  const rows = await sql<ProviderRow[]>`SELECT * FROM ai_providers WHERE ${inWs('workspace_id')} ORDER BY is_default DESC, created_at`;
  return rows.map(publicProvider);
}

export async function getProvider(id: string): Promise<ProviderRow> {
  const [p] = await sql<ProviderRow[]>`SELECT * FROM ai_providers WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!p) throw new HttpError(404, 'AI provider not found');
  return p;
}

export async function createProvider(raw: unknown) {
  const i = providerInput.parse(raw);
  const base = normalizeBase(i.kind, i.base_url);
  await checkReachable(base);
  if (!i.api_key && (i.kind === 'openai' || i.kind === 'openrouter' || i.kind === 'anthropic')) throw new HttpError(400, 'API key is required');
  const ws = requireWs();
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_providers WHERE workspace_id = ${ws}`;
  const makeDefault = i.is_default ?? n === 0;
  return sql.begin(async (tx) => {
    if (makeDefault) await tx`UPDATE ai_providers SET is_default = false WHERE workspace_id = ${ws}`;
    const [p] = await tx<ProviderRow[]>`
      INSERT INTO ai_providers (workspace_id, name, kind, base_url, api_key_enc, default_model, is_default)
      VALUES (${ws}, ${i.name}, ${i.kind}, ${base}, ${i.api_key ? encrypt(i.api_key) : null}, ${i.default_model ?? ''}, ${makeDefault})
      RETURNING *`;
    return publicProvider(p!);
  });
}

export async function updateProvider(id: string, raw: unknown) {
  const cur = await getProvider(id);
  const i = providerInput.partial().parse(raw);
  const kind = i.kind ?? cur.kind;
  let base = cur.base_url;
  if (i.base_url) base = normalizeBase(kind, i.base_url);
  else if (kind !== cur.kind) base = normalizeBase(kind, DEFAULT_BASE[kind] || cur.base_url);
  if (base !== cur.base_url) await checkReachable(base);
  const keyEnc = i.api_key === undefined ? cur.api_key_enc : i.api_key ? encrypt(i.api_key) : null;
  return sql.begin(async (tx) => {
    if (i.is_default) await tx`UPDATE ai_providers SET is_default = false WHERE workspace_id = ${cur.workspace_id}`;
    const [p] = await tx<ProviderRow[]>`
      UPDATE ai_providers SET name = ${i.name ?? cur.name}, kind = ${kind}, base_url = ${base}, api_key_enc = ${keyEnc},
        default_model = ${i.default_model ?? cur.default_model}, is_default = ${i.is_default ?? cur.is_default}, updated_at = now()
      WHERE id = ${id} RETURNING *`;
    return publicProvider(p!);
  });
}

export async function deleteProvider(id: string) {
  const p = await getProvider(id);
  await sql`DELETE FROM ai_providers WHERE id = ${id}`;
  if (p.is_default) {
    await sql`UPDATE ai_providers SET is_default = true WHERE id = (SELECT id FROM ai_providers WHERE workspace_id = ${p.workspace_id} ORDER BY created_at LIMIT 1)`;
  }
  return { ok: true };
}

/** Provider to use: the given one, else the workspace default. */
export async function resolveProvider(workspaceId: string, providerId?: string | null): Promise<ProviderRow> {
  const rows = providerId
    ? await sql<ProviderRow[]>`SELECT * FROM ai_providers WHERE id = ${providerId} AND workspace_id = ${workspaceId}`
    : await sql<ProviderRow[]>`SELECT * FROM ai_providers WHERE workspace_id = ${workspaceId} ORDER BY is_default DESC, created_at LIMIT 1`;
  if (!rows[0]) throw new HttpError(400, 'Add an AI provider first (Settings > AI providers)');
  return rows[0];
}

// ---------------------------------------------------------------- HTTP

export class AiError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

function headersFor(p: ProviderRow): Record<string, string> {
  const key = p.api_key_enc ? decrypt(p.api_key_enc) : '';
  const h: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'igauto/1.0' };
  if (wireFormat(p.kind) === 'anthropic') {
    if (key) h['x-api-key'] = key;
    h['anthropic-version'] = '2023-06-01';
  } else if (key) {
    h.Authorization = `Bearer ${key}`;
  }
  if (p.kind === 'openrouter') h['X-Title'] = 'igauto';
  return h;
}

/** Anthropic base URLs are given without /v1 (https://api.anthropic.com); compatible ones sometimes with it. */
function anthropicUrl(base: string, path: string) {
  return /\/v1$/.test(base) ? `${base}${path}` : `${base}/v1${path}`;
}

async function call(p: ProviderRow, method: 'GET' | 'POST', url: string, body: unknown, timeoutMs: number): Promise<any> {
  await assertPublicUrl(url).catch((err) => {
    throw new AiError(`Base URL: ${err.message}`);
  });
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: headersFor(p),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
  } catch (err: any) {
    throw new AiError(err?.name === 'TimeoutError' ? `${p.name} did not answer within ${Math.round(timeoutMs / 1000)} seconds` : `Could not reach ${p.name}: ${err?.message ?? err}`);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = data?.error?.message ?? data?.error?.type ?? data?.message ?? (typeof data?.error === 'string' ? data.error : null) ?? text.slice(0, 200) ?? '';
    const hint = res.status === 401 || res.status === 403 ? ' (check the API key)' : res.status === 404 ? ' (check the base URL and model name)' : res.status === 429 ? ' (rate limit or no credit left)' : '';
    throw new AiError(`${p.name}: HTTP ${res.status} ${String(msg).slice(0, 300)}${hint}`.trim(), res.status);
  }
  if (data === null) throw new AiError(`${p.name} returned something that is not JSON`);
  return data;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface CompleteOptions {
  model?: string;
  system: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number | null;
  timeoutMs?: number;
  purpose: string;
}

export interface CompleteResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Merge consecutive messages of the same role (Anthropic requires alternating roles) and start with the user. */
export function normalizeMessages(msgs: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of msgs) {
    const c = String(m.content ?? '').trim();
    if (!c) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += '\n' + c;
    else out.push({ role: m.role, content: c });
  }
  while (out.length && out[0]!.role !== 'user') out.shift();
  return out;
}

function textOfOpenAI(data: any): string {
  const c = data?.choices?.[0]?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x: any) => (typeof x === 'string' ? x : x?.text ?? '')).join('');
  return '';
}

export async function complete(p: ProviderRow, o: CompleteOptions): Promise<CompleteResult> {
  const model = (o.model || p.default_model || '').trim();
  if (!model) throw new AiError(`Pick a model for ${p.name} (Settings > AI providers)`);
  const messages = normalizeMessages(o.messages);
  if (!messages.length) throw new AiError('Nothing to send to the model');
  const maxTokens = Math.min(Math.max(o.maxTokens ?? 800, 16), 32000);
  const started = Date.now();
  let result: CompleteResult;
  try {
    if (wireFormat(p.kind) === 'anthropic') {
      const body: any = { model, max_tokens: maxTokens, system: o.system, messages };
      if (o.temperature != null) body.temperature = o.temperature;
      const data = await call(p, 'POST', anthropicUrl(p.base_url, '/messages'), body, o.timeoutMs ?? 90_000);
      const text = (data?.content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
      result = { text, model: data?.model ?? model, inputTokens: data?.usage?.input_tokens ?? 0, outputTokens: data?.usage?.output_tokens ?? 0 };
      if (!text && data?.stop_reason === 'max_tokens') throw new AiError('The model used up its token limit before answering; raise "max tokens"');
    } else {
      const body: any = { model, messages: [{ role: 'system', content: o.system }, ...messages] };
      // OpenAI's newer models only take max_completion_tokens; other OpenAI-style servers take max_tokens
      if (p.kind === 'openai') body.max_completion_tokens = maxTokens;
      else body.max_tokens = maxTokens;
      if (o.temperature != null) body.temperature = o.temperature;
      const data = await call(p, 'POST', `${p.base_url}/chat/completions`, body, o.timeoutMs ?? 90_000);
      const text = textOfOpenAI(data);
      result = { text, model: data?.model ?? model, inputTokens: data?.usage?.prompt_tokens ?? 0, outputTokens: data?.usage?.completion_tokens ?? 0 };
      if (!text && data?.choices?.[0]?.finish_reason === 'length') throw new AiError('The model used up its token limit before answering; raise "max tokens"');
    }
    if (!result.text.trim()) throw new AiError(`${p.name} returned an empty answer`);
    await logUsage(p, o.purpose, result.model, result.inputTokens, result.outputTokens, true, null, Date.now() - started);
    return result;
  } catch (err: any) {
    await logUsage(p, o.purpose, model, 0, 0, false, String(err?.message ?? err), Date.now() - started);
    if (err instanceof AiError) throw err;
    throw new AiError(String(err?.message ?? err));
  }
}

async function logUsage(p: ProviderRow, purpose: string, model: string, inTok: number, outTok: number, ok: boolean, error: string | null, ms: number) {
  try {
    await sql`INSERT INTO ai_usage (workspace_id, provider_id, purpose, model, input_tokens, output_tokens, ok, error, ms)
      VALUES (${p.workspace_id}, ${p.id}, ${purpose}, ${model}, ${inTok}, ${outTok}, ${ok}, ${error?.slice(0, 500) ?? null}, ${ms})`;
  } catch (err) {
    logger.warn({ err }, 'ai usage log failed');
  }
}

/** Models the provider offers (best effort: some compatible servers have no list). */
export async function listModels(p: ProviderRow): Promise<{ id: string; name?: string }[]> {
  const url = wireFormat(p.kind) === 'anthropic' ? anthropicUrl(p.base_url, '/models?limit=1000') : `${p.base_url}/models`;
  const data = await call(p, 'GET', url, undefined, 20_000);
  const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
  return list
    .map((m) => ({ id: String(m?.id ?? m?.name ?? ''), name: m?.display_name ?? m?.name ?? undefined }))
    .filter((m) => m.id)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Check the key, base URL and model with a tiny request. */
export async function testProvider(id: string, model?: string) {
  const p = await getProvider(id);
  let ok = false;
  let message = '';
  let reply = '';
  try {
    const r = await complete(p, {
      model: model || p.default_model,
      system: 'You are a connection test. Answer with the single word OK.',
      messages: [{ role: 'user', content: 'Say OK.' }],
      maxTokens: 400,
      timeoutMs: 45_000,
      purpose: 'test',
    });
    ok = true;
    reply = r.text.trim().slice(0, 100);
    message = `Works: ${r.model} answered "${reply}"`;
  } catch (err: any) {
    message = String(err?.message ?? err).slice(0, 500);
  }
  await sql`UPDATE ai_providers SET last_test_at = now(), last_test_ok = ${ok}, last_test_message = ${message} WHERE id = ${id}`;
  return { ok, message };
}

export async function usageSummary(days = 30) {
  return sql`
    SELECT u.purpose, coalesce(p.name, 'deleted provider') AS provider, u.model,
      count(*)::int AS calls, count(*) FILTER (WHERE NOT u.ok)::int AS failed,
      coalesce(sum(u.input_tokens), 0)::int AS input_tokens, coalesce(sum(u.output_tokens), 0)::int AS output_tokens
    FROM ai_usage u LEFT JOIN ai_providers p ON p.id = u.provider_id
    WHERE ${inWs('u.workspace_id')} AND u.created_at > now() - make_interval(days => ${Math.min(Math.max(days, 1), 365)}::int)
    GROUP BY 1, 2, 3 ORDER BY calls DESC`;
}

/** Pull the first JSON object out of a model answer (models sometimes wrap it in ```json fences or add words). */
export function extractJson(text: string): any | null {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t);
  } catch {}
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(t.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
