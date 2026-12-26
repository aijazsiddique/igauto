import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { logger } from '../logger.js';
import { IgAccountRow, clientFor, getAccount, handleGraphError } from './accounts.js';
import { ContactRow, addTag } from './contacts.js';
import { MessageData, contactVars, interpolate, sendMessageData } from './messaging.js';
import { getFlow, messageDataSchema, startFlow } from './flows.js';
import { emit } from './events.js';
import { inWs, requireWs } from '../context.js';
import { Assignment, assignForAutomation, markSent } from './abtests.js';

export const TRIGGER_TYPES = [
  'comment',
  'live_comment',
  'dm_keyword',
  'story_reply',
  'story_mention',
  'default_reply',
  'welcome',
  'ref_url',
  'ice_breaker',
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

const inlineMessageSchema = messageDataSchema.refine(
  (m) => !(m.buttons ?? []).some((b) => b.type === 'postback') && !(m.cards ?? []).some((c) => (c.buttons ?? []).some((b) => b.type === 'postback')),
  { message: 'Inline automation messages support link buttons only. Use a flow for postback buttons.' },
);

export const automationConfigSchema = z
  .object({
    keywords: z.array(z.string().min(1).max(100)).max(50).optional(),
    match: z.enum(['contains', 'exact', 'starts_with', 'any']).optional(),
    media_mode: z.enum(['any', 'specific']).optional(),
    media_ids: z.array(z.string().max(64)).max(100).optional(),
    public_reply_enabled: z.boolean().optional(),
    public_replies: z.array(z.string().min(1).max(300)).max(20).optional(),
    dm_enabled: z.boolean().optional(),
    once_per_contact: z.boolean().optional(),
    cooldown_minutes: z.number().int().min(0).max(525600).optional(),
    message: inlineMessageSchema.optional(),
    add_tags: z.array(z.string().min(1).max(64)).max(20).optional(),
    ref: z.string().max(100).optional(),
    question: z.string().max(80).optional(),
    exclude_replies: z.boolean().optional(),
  })
  .strict();

export const automationInputSchema = z.object({
  account_id: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(120),
  trigger_type: z.enum(TRIGGER_TYPES),
  active: z.boolean().optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  config: automationConfigSchema.default({}),
  flow_id: z.string().uuid().nullable().optional(),
});

export type AutomationInput = z.infer<typeof automationInputSchema>;
export type AutomationConfig = z.infer<typeof automationConfigSchema>;

export interface AutomationRow {
  id: string;
  workspace_id: string;
  account_id: string | null;
  name: string;
  trigger_type: TriggerType;
  active: boolean;
  priority: number;
  config: AutomationConfig;
  flow_id: string | null;
  triggered_count: number;
  last_triggered_at: Date | null;
  created_at: Date;
}

/** Account and flow must belong to the same workspace as the automation. */
async function checkRefs(i: { account_id?: string | null; flow_id?: string | null }) {
  if (i.account_id) await getAccount(i.account_id);
  if (i.flow_id) await getFlow(i.flow_id);
}

function checkSemantics(input: { trigger_type: string; config: AutomationConfig; flow_id?: string | null }) {
  const c = input.config;
  if (!input.flow_id && !c.message && !(input.trigger_type === 'comment' && c.public_reply_enabled)) {
    throw new HttpError(400, 'Automation needs a flow or an inline message to send');
  }
  if (['dm_keyword'].includes(input.trigger_type) && c.match !== 'any' && !(c.keywords ?? []).length) {
    throw new HttpError(400, 'Add at least one keyword (or set match to "any")');
  }
  if (input.trigger_type === 'ref_url' && !c.ref) throw new HttpError(400, 'ref_url automations need a ref value');
  if (input.trigger_type === 'ice_breaker' && !c.question) throw new HttpError(400, 'ice_breaker automations need a question');
}

export async function listAutomations(accountId?: string) {
  return sql<AutomationRow[]>`
    SELECT a.*, f.name AS flow_name,
      (SELECT jsonb_build_object('id', t.id, 'status', t.status, 'variants', (SELECT count(*) FROM ab_variants v WHERE v.test_id = t.id))
        FROM ab_tests t WHERE t.automation_id = a.id AND t.status <> 'completed' LIMIT 1) AS ab_test
    FROM automations a LEFT JOIN flows f ON f.id = a.flow_id
    WHERE (${accountId ?? null}::uuid IS NULL OR a.account_id IS NULL OR a.account_id = ${accountId ?? null}::uuid)
      AND ${inWs('a.workspace_id')}
    ORDER BY a.created_at DESC`;
}

export async function getAutomation(id: string): Promise<AutomationRow> {
  const rows = await sql<AutomationRow[]>`SELECT * FROM automations WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!rows[0]) throw new HttpError(404, 'Automation not found');
  return rows[0];
}

export async function createAutomation(raw: unknown) {
  const parsed = automationInputSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'Invalid automation', parsed.error.issues.slice(0, 10));
  const i = parsed.data;
  checkSemantics(i);
  await checkRefs(i);
  const [row] = await sql<AutomationRow[]>`
    INSERT INTO automations (workspace_id, account_id, name, trigger_type, active, priority, config, flow_id)
    VALUES (${requireWs()}, ${i.account_id ?? null}, ${i.name}, ${i.trigger_type}, ${i.active ?? true}, ${i.priority ?? 0}, ${sql.json(i.config as any)}, ${i.flow_id ?? null})
    RETURNING *`;
  if (i.trigger_type === 'ice_breaker') await syncIceBreakers(row!.account_id, row!.workspace_id).catch(() => {});
  return row!;
}

export async function updateAutomation(id: string, raw: unknown) {
  const cur = await getAutomation(id);
  const merged = { ...cur, ...(raw as object) } as any;
  const parsed = automationInputSchema.safeParse({
    account_id: merged.account_id,
    name: merged.name,
    trigger_type: merged.trigger_type,
    active: merged.active,
    priority: merged.priority,
    config: merged.config,
    flow_id: merged.flow_id,
  });
  if (!parsed.success) throw new HttpError(400, 'Invalid automation', parsed.error.issues.slice(0, 10));
  const i = parsed.data;
  checkSemantics(i);
  await checkRefs(i);
  const [row] = await sql<AutomationRow[]>`
    UPDATE automations SET account_id = ${i.account_id ?? null}, name = ${i.name}, trigger_type = ${i.trigger_type},
      active = ${i.active ?? true}, priority = ${i.priority ?? 0}, config = ${sql.json(i.config as any)},
      flow_id = ${i.flow_id ?? null}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  if (i.trigger_type === 'ice_breaker' || cur.trigger_type === 'ice_breaker') {
    await syncIceBreakers(row!.account_id, row!.workspace_id).catch(() => {});
    if (cur.account_id !== row!.account_id) await syncIceBreakers(cur.account_id, cur.workspace_id).catch(() => {});
  }
  return row!;
}

export async function deleteAutomation(id: string) {
  const cur = await getAutomation(id);
  await sql`DELETE FROM automations WHERE id = ${id}`;
  if (cur.trigger_type === 'ice_breaker') await syncIceBreakers(cur.account_id, cur.workspace_id).catch(() => {});
}

/** Push ice breaker automations of an account (or all accounts of the workspace when null) to Instagram (max 4). */
export async function syncIceBreakers(accountId: string | null, workspaceId?: string) {
  const accounts = accountId
    ? [await getAccount(accountId)]
    : await sql<IgAccountRow[]>`SELECT * FROM ig_accounts WHERE status = 'active' AND workspace_id = ${workspaceId ?? requireWs()}`;
  for (const a of accounts) {
    const autos = await sql<AutomationRow[]>`
      SELECT * FROM automations WHERE trigger_type = 'ice_breaker' AND active
        AND (account_id = ${a.id} OR (account_id IS NULL AND workspace_id = ${a.workspace_id})) ORDER BY priority DESC, created_at LIMIT 4`;
    const client = clientFor(a);
    try {
      if (autos.length) await client.setIceBreakers(autos.map((x) => ({ question: x.config.question!, payload: `IB|${x.id}` })));
      else await client.deleteIceBreakers().catch(() => {});
    } catch (err) {
      await handleGraphError(a, err);
      throw err;
    }
  }
}

// ---------- matching ----------

export function normalize(s: string) {
  return s
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function keywordMatch(text: string, keywords: string[] = [], match: AutomationConfig['match'] = 'contains'): boolean {
  if (match === 'any') return true;
  const t = normalize(text);
  if (!t) return false;
  return keywords.some((k) => {
    const kw = normalize(k);
    if (!kw) return false;
    if (match === 'exact') return t === kw || t.replace(/[^\p{L}\p{N} ]/gu, '').trim() === kw;
    if (match === 'starts_with') return t.startsWith(kw);
    // contains as whole word/phrase when possible
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(t) || (kw.length >= 4 && t.includes(kw));
  });
}

export async function candidateAutomations(account: Pick<IgAccountRow, 'id' | 'workspace_id'>, types: TriggerType[]): Promise<AutomationRow[]> {
  return sql<AutomationRow[]>`
    SELECT * FROM automations
    WHERE active AND trigger_type = ANY(${types})
      AND (account_id = ${account.id} OR (account_id IS NULL AND workspace_id = ${account.workspace_id}))
    ORDER BY priority DESC, (account_id IS NULL) ASC, created_at ASC`;
}

async function passesLimits(a: AutomationRow, contact: ContactRow): Promise<boolean> {
  if (a.config.once_per_contact) {
    const r = await sql`SELECT 1 FROM events WHERE automation_id = ${a.id} AND contact_id = ${contact.id} AND type = 'automation.triggered' LIMIT 1`;
    if (r.length) return false;
  }
  const cooldown = a.config.cooldown_minutes ?? (a.trigger_type === 'default_reply' ? 1440 : 0);
  if (cooldown > 0) {
    const r = await sql`
      SELECT 1 FROM events WHERE automation_id = ${a.id} AND contact_id = ${contact.id} AND type = 'automation.triggered'
        AND created_at > now() - ${cooldown + ' minutes'}::interval LIMIT 1`;
    if (r.length) return false;
  }
  return true;
}

/** Run an automation for a contact. Returns false if limits blocked it. */
export async function fireAutomation(
  a: AutomationRow,
  account: IgAccountRow,
  contact: ContactRow,
  ctx: { commentId?: string; text?: string; trigger: string; ab?: Assignment | null },
): Promise<boolean> {
  if (!(await passesLimits(a, contact))) return false;
  // A/B test: which version this person gets (comment automations pick it earlier, for the public reply)
  const ab = ctx.ab !== undefined ? ctx.ab : await assignForAutomation(a.id, contact.id, account.id);
  const v = ab?.variant;
  const flowId = v?.flow_id ?? (v?.message ? null : a.flow_id);
  const message = v?.flow_id ? null : ((v?.message as MessageData | null) ?? (a.config.message as MessageData | undefined) ?? null);
  await sql`UPDATE automations SET triggered_count = triggered_count + 1, last_triggered_at = now() WHERE id = ${a.id}`;
  await emit({ type: 'automation.triggered', accountId: account.id, contactId: contact.id, automationId: a.id, data: { trigger: ctx.trigger, text: ctx.text ?? null, ...(ab ? { ab_test_variant: ab.variant.key } : {}) } });
  for (const t of a.config.add_tags ?? []) await addTag(contact, t);
  if (ctx.commentId && a.config.dm_enabled === false) return true;
  try {
    const abIds = ab ? [ab.id] : undefined;
    if (flowId) {
      await startFlow(flowId, account, contact, { automationId: a.id, commentId: ctx.commentId, trigger: ctx.trigger, abAssignmentIds: abIds });
    } else if (message) {
      await sendMessageData(account, contact, message, { source: 'automation', commentId: ctx.commentId, automationId: a.id, abAssignmentIds: abIds });
    }
  } catch (err: any) {
    logger.warn({ err: err.message, automation: a.id }, 'automation send failed');
    await emit({ type: 'automation.failed', accountId: account.id, contactId: contact.id, automationId: a.id, data: { error: err.message } });
  }
  return true;
}

/** Comment automation: public reply + private reply DM */
export async function handleCommentAutomations(
  account: IgAccountRow,
  contact: ContactRow,
  comment: { id: string; text: string; mediaId?: string; parentId?: string; live?: boolean },
): Promise<string | null> {
  const types: TriggerType[] = comment.live ? ['live_comment'] : ['comment'];
  const autos = await candidateAutomations(account, types);
  for (const a of autos) {
    const c = a.config;
    if (c.media_mode === 'specific' && !(c.media_ids ?? []).includes(comment.mediaId ?? '')) continue;
    if (c.exclude_replies && comment.parentId) continue;
    const kws = c.keywords ?? [];
    if (!keywordMatch(comment.text, kws, kws.length ? (c.match ?? 'contains') : 'any')) continue;
    // dedupe: one automation per comment
    const claimed = await sql`INSERT INTO processed_comments (comment_id, account_id, automation_id) VALUES (${comment.id}, ${account.id}, ${a.id}) ON CONFLICT DO NOTHING RETURNING 1`;
    if (!claimed.length) return null;
    const ab = await assignForAutomation(a.id, contact.id, account.id);
    const replies = ab?.variant.public_replies?.length ? ab.variant.public_replies : (c.public_replies ?? []);
    if (c.public_reply_enabled && replies.length) {
      const pick = replies[Math.floor(Math.random() * replies.length)]!;
      const text = interpolate(pick, contactVars(contact, account));
      try {
        await clientFor(account).replyToComment(comment.id, text);
        await sql`UPDATE comments SET replied = true WHERE id = ${comment.id}`;
        await emit({ type: 'comment.replied', accountId: account.id, contactId: contact.id, automationId: a.id, data: { comment_id: comment.id, text } });
        if (ab) await markSent([ab.id]);
      } catch (err: any) {
        logger.warn({ err: err.message }, 'public comment reply failed');
        await handleGraphError(account, err);
      }
    }
    const fired = await fireAutomation(a, account, contact, { commentId: comment.id, text: comment.text, trigger: types[0]!, ab });
    if (fired) return a.id;
    // limits blocked: release claim so another automation could match next time? keep claim to avoid spam
    return null;
  }
  return null;
}

export async function automationStats(id: string) {
  await getAutomation(id);
  const [s] = await sql`
    SELECT
      count(*) FILTER (WHERE type = 'automation.triggered')::int AS triggered,
      count(*) FILTER (WHERE type = 'automation.triggered' AND created_at > now() - interval '7 days')::int AS triggered_7d,
      count(*) FILTER (WHERE type = 'automation.failed')::int AS failed,
      count(DISTINCT contact_id) FILTER (WHERE type = 'automation.triggered')::int AS unique_contacts
    FROM events WHERE automation_id = ${id}`;
  return s;
}
