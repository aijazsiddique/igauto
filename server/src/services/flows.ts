import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { assertPublicUrl } from '../util/net.js';
import { IgAccountRow, getAccount } from './accounts.js';
import { ContactRow, addTag, contactTags, getContact, inWindow, refreshProfile, removeTag, setField } from './contacts.js';
import { MessageData, OutsideWindowError, contactVars, interpolate, sendMessageData } from './messaging.js';
import { emit } from './events.js';
import { inWs, requireWs } from '../context.js';
import { checkoutMessage } from './sales.js';
import { pickSplitBranch } from './abtests.js';

// ---------- Schema ----------

const buttonSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(40),
  type: z.enum(['url', 'postback']),
  url: z.string().max(2000).optional(),
});

export const messageDataSchema = z.object({
  text: z.string().max(2000).optional(),
  buttons: z.array(buttonSchema).max(3).optional(),
  quick_replies: z.array(z.object({ id: z.string().min(1).max(64), title: z.string().min(1).max(40) })).max(13).optional(),
  media: z.array(z.object({ type: z.enum(['image', 'video', 'audio', 'file']), url: z.string().min(1).max(2000) })).max(10).optional(),
  cards: z
    .array(
      z.object({
        id: z.string().max(64).optional(),
        title: z.string().min(1).max(80),
        subtitle: z.string().max(80).optional(),
        image_url: z.string().max(2000).optional(),
        url: z.string().max(2000).optional(),
        buttons: z.array(buttonSchema).max(3).optional(),
      }),
    )
    .max(10)
    .optional(),
});

const ruleSchema = z.object({
  field: z.enum(['tag', 'custom_field', 'is_follower', 'is_following', 'username', 'subscribed', 'in_window']),
  op: z.enum(['has', 'not_has', 'eq', 'neq', 'contains', 'not_contains', 'gt', 'lt', 'is_set', 'not_set', 'is_true', 'is_false']),
  key: z.string().max(64).optional(),
  value: z.string().max(500).optional(),
});

const actionSchema = z.object({
  type: z.enum(['add_tag', 'remove_tag', 'set_field', 'clear_field', 'subscribe', 'unsubscribe', 'pause_automation', 'notify', 'resume_automation']),
  tag: z.string().max(64).optional(),
  key: z.string().max(64).optional(),
  value: z.string().max(2000).optional(),
  minutes: z.number().int().min(1).max(100000).optional(),
});

export const nodeSchema = z.discriminatedUnion('type', [
  z.object({ id: z.string(), type: z.literal('start'), position: z.any().optional(), data: z.object({}).passthrough().optional() }),
  z.object({ id: z.string(), type: z.literal('message'), position: z.any().optional(), data: messageDataSchema }),
  z.object({
    id: z.string(),
    type: z.literal('condition'),
    position: z.any().optional(),
    data: z.object({ match: z.enum(['all', 'any']).default('all'), rules: z.array(ruleSchema).max(20) }),
  }),
  z.object({ id: z.string(), type: z.literal('action'), position: z.any().optional(), data: z.object({ actions: z.array(actionSchema).max(20) }) }),
  z.object({ id: z.string(), type: z.literal('delay'), position: z.any().optional(), data: z.object({ seconds: z.number().int().min(1).max(30 * 86400) }) }),
  z.object({
    id: z.string(),
    type: z.literal('input'),
    position: z.any().optional(),
    data: z.object({
      text: z.string().min(1).max(1000),
      field_key: z.string().regex(/^[a-zA-Z0-9_]{1,64}$/),
      validation: z.enum(['any', 'email', 'phone', 'number', 'url']).default('any'),
      invalid_text: z.string().max(1000).optional(),
      quick_replies: z.array(z.object({ id: z.string(), title: z.string().min(1).max(40) })).max(13).optional(),
    }),
  }),
  z.object({
    id: z.string(),
    type: z.literal('randomizer'),
    position: z.any().optional(),
    data: z.object({ branches: z.array(z.object({ id: z.string(), weight: z.number().min(0).max(100) })).min(1).max(10) }),
  }),
  z.object({ id: z.string(), type: z.literal('goto'), position: z.any().optional(), data: z.object({ flow_id: z.union([z.string().uuid(), z.literal('')]).optional() }) }),
  z.object({
    id: z.string(),
    type: z.literal('webhook'),
    position: z.any().optional(),
    data: z.object({
      url: z.union([z.string().url(), z.literal('')]).optional(),
      method: z.enum(['POST', 'GET']).default('POST'),
      headers: z.record(z.string(), z.string()).optional(),
      save_to_field: z.string().regex(/^[a-zA-Z0-9_]{1,64}$/).optional(),
    }),
  }),
  z.object({
    id: z.string(),
    type: z.literal('checkout'),
    position: z.any().optional(),
    data: z.object({
      product_id: z.union([z.string().uuid(), z.literal('')]).optional(),
      text: z.string().max(1000).optional(),
      button_title: z.string().max(40).optional(),
    }),
  }),
  z.object({ id: z.string(), type: z.literal('end'), position: z.any().optional(), data: z.object({}).passthrough().optional() }),
]);

export const edgeSchema = z.object({
  id: z.string().optional(),
  source: z.string(),
  sourceHandle: z.string().nullish(),
  target: z.string(),
});

export const graphSchema = z.object({ nodes: z.array(nodeSchema).max(300), edges: z.array(edgeSchema).max(1000) });

export type FlowNode = z.infer<typeof nodeSchema>;
export type FlowGraph = z.infer<typeof graphSchema>;

export interface FlowRow {
  id: string;
  workspace_id: string;
  account_id: string | null;
  name: string;
  description: string;
  graph: FlowGraph;
  start_node_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export function validateGraph(input: unknown): { graph: FlowGraph; startNodeId: string | null } {
  const parsed = graphSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'Invalid flow graph', parsed.error.issues.slice(0, 10));
  const graph = parsed.data;
  const ids = new Set<string>();
  for (const n of graph.nodes) {
    if (ids.has(n.id)) throw new HttpError(400, `Duplicate node id ${n.id}`);
    ids.add(n.id);
  }
  for (const e of graph.edges) {
    if (!ids.has(e.source) || !ids.has(e.target)) throw new HttpError(400, `Edge ${e.source} -> ${e.target} references a missing node`);
  }
  graph.edges = graph.edges.map((e, i) => ({ ...e, id: e.id ?? `e${i}_${e.source}_${e.sourceHandle ?? 'next'}`, sourceHandle: e.sourceHandle ?? 'next' }));
  const start = graph.nodes.find((n) => n.type === 'start');
  // flows without an explicit start node begin at the first node with no incoming edge
  const incoming = new Set(graph.edges.map((e) => e.target));
  const startNodeId = start?.id ?? graph.nodes.find((n) => !incoming.has(n.id))?.id ?? graph.nodes[0]?.id ?? null;
  return { graph, startNodeId };
}

// ---------- CRUD ----------

export async function listFlows(accountId?: string) {
  return sql`
    SELECT f.id, f.account_id, f.name, f.description, f.created_at, f.updated_at,
      jsonb_array_length(f.graph->'nodes') AS node_count,
      (SELECT count(*)::int FROM flow_runs r WHERE r.flow_id = f.id) AS runs,
      (SELECT count(*)::int FROM automations a WHERE a.flow_id = f.id) AS automations
    FROM flows f
    WHERE (${accountId ?? null}::uuid IS NULL OR f.account_id IS NULL OR f.account_id = ${accountId ?? null}::uuid)
      AND ${inWs('f.workspace_id')}
    ORDER BY f.updated_at DESC`;
}

export async function getFlow(id: string): Promise<FlowRow> {
  const rows = await sql<FlowRow[]>`SELECT * FROM flows WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!rows[0]) throw new HttpError(404, 'Flow not found');
  return rows[0];
}

/** Goto steps, checkout steps and the flow's account must point at things in the same workspace. */
async function checkFlowRefs(graph: FlowGraph, accountId: string | null | undefined, workspaceId: string) {
  if (accountId) {
    const a = await sql`SELECT 1 FROM ig_accounts WHERE id = ${accountId} AND workspace_id = ${workspaceId}`;
    if (!a.length) throw new HttpError(404, 'Account not found');
  }
  for (const n of graph.nodes) {
    if (n.type === 'goto' && n.data.flow_id) {
      const f = await sql`SELECT 1 FROM flows WHERE id = ${n.data.flow_id} AND workspace_id = ${workspaceId}`;
      if (!f.length) throw new HttpError(400, `Step "${n.id}" goes to a flow that does not exist`);
    }
    if (n.type === 'checkout' && n.data.product_id) {
      const p = await sql`SELECT 1 FROM products WHERE id = ${n.data.product_id} AND workspace_id = ${workspaceId}`;
      if (!p.length) throw new HttpError(400, `Step "${n.id}" uses a product that does not exist`);
    }
  }
}

export async function createFlow(input: { name: string; description?: string; account_id?: string | null; graph?: unknown }) {
  const { graph, startNodeId } = validateGraph(input.graph ?? defaultGraph());
  const ws = requireWs();
  await checkFlowRefs(graph, input.account_id, ws);
  const [row] = await sql<FlowRow[]>`
    INSERT INTO flows (workspace_id, account_id, name, description, graph, start_node_id)
    VALUES (${ws}, ${input.account_id ?? null}, ${input.name}, ${input.description ?? ''}, ${sql.json(graph as any)}, ${startNodeId})
    RETURNING *`;
  return row!;
}

export async function updateFlow(id: string, input: { name?: string; description?: string; account_id?: string | null; graph?: unknown }) {
  const cur = await getFlow(id);
  let graph = cur.graph;
  let startNodeId = cur.start_node_id;
  if (input.graph !== undefined) ({ graph, startNodeId } = validateGraph(input.graph));
  await checkFlowRefs(graph, input.account_id === undefined ? cur.account_id : input.account_id, cur.workspace_id);
  const [row] = await sql<FlowRow[]>`
    UPDATE flows SET name = ${input.name ?? cur.name}, description = ${input.description ?? cur.description},
      account_id = ${input.account_id === undefined ? cur.account_id : input.account_id},
      graph = ${sql.json(graph as any)}, start_node_id = ${startNodeId}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  return row!;
}

export async function deleteFlow(id: string) {
  await getFlow(id);
  await sql`DELETE FROM flows WHERE id = ${id}`;
}

export async function duplicateFlow(id: string) {
  const f = await getFlow(id);
  return createFlow({ name: `${f.name} (copy)`, description: f.description, account_id: f.account_id, graph: f.graph });
}

export function defaultGraph(): FlowGraph {
  return {
    nodes: [
      { id: 'start', type: 'start', position: { x: 40, y: 120 }, data: {} },
      { id: 'm1', type: 'message', position: { x: 320, y: 80 }, data: { text: 'Hi {{first_name}}! 👋' } },
    ],
    edges: [{ id: 'e1', source: 'start', sourceHandle: 'next', target: 'm1' }],
  };
}

// ---------- Engine ----------

export interface RunRow {
  id: string;
  flow_id: string;
  contact_id: string;
  automation_id: string | null;
  status: string;
  current_node_id: string | null;
  context: RunContext;
  created_at: Date;
}

export interface RunContext {
  comment_id?: string;
  private_reply_used?: boolean;
  trigger?: string;
  last_input?: string;
  steps?: number;
  /** A/B test assignments this run belongs to (link buttons counted, person counted as reached) */
  ab_assignment_ids?: string[];
  [k: string]: unknown;
}

const PAYLOAD_PREFIX = 'IGA';

export function makePayload(flowId: string, nodeId: string, handle: string) {
  return `${PAYLOAD_PREFIX}|${flowId}|${nodeId}|${handle}`;
}

export function parsePayload(p: string | undefined | null): { flowId: string; nodeId: string; handle: string } | null {
  if (!p) return null;
  const parts = p.split('|');
  if (parts[0] !== PAYLOAD_PREFIX || parts.length < 4) return null;
  return { flowId: parts[1]!, nodeId: parts[2]!, handle: parts.slice(3).join('|') };
}

function nextTarget(graph: FlowGraph, nodeId: string, handle: string): string | null {
  const e = graph.edges.find((x) => x.source === nodeId && (x.sourceHandle ?? 'next') === handle);
  return e?.target ?? null;
}

async function setRun(runId: string, patch: { status?: string; current?: string | null; context?: RunContext; error?: string | null }) {
  await sql`
    UPDATE flow_runs SET
      status = COALESCE(${patch.status ?? null}, status),
      current_node_id = ${patch.current === undefined ? sql`current_node_id` : patch.current},
      context = ${patch.context ? sql.json(patch.context as any) : sql`context`},
      error = ${patch.error === undefined ? sql`error` : patch.error},
      updated_at = now()
    WHERE id = ${runId}`;
}

export async function startFlow(
  flowId: string,
  account: IgAccountRow,
  contact: ContactRow,
  ctx: { automationId?: string | null; commentId?: string; trigger?: string; startNodeId?: string; abAssignmentIds?: string[] } = {},
): Promise<string> {
  const flow = await getFlow(flowId);
  if (flow.workspace_id !== account.workspace_id) throw new HttpError(404, 'Flow not found');
  const start = ctx.startNodeId ?? flow.start_node_id;
  if (!start) throw new HttpError(400, 'Flow has no nodes');
  // cancel previous runs of this contact that wait for input, to avoid ambiguity
  await sql`UPDATE flow_runs SET status = 'cancelled', updated_at = now() WHERE contact_id = ${contact.id} AND status IN ('waiting_input')`;
  const context: RunContext = { trigger: ctx.trigger, comment_id: ctx.commentId, steps: 0 };
  if (ctx.abAssignmentIds?.length) context.ab_assignment_ids = ctx.abAssignmentIds;
  const [run] = await sql<RunRow[]>`
    INSERT INTO flow_runs (flow_id, contact_id, automation_id, status, current_node_id, context)
    VALUES (${flowId}, ${contact.id}, ${ctx.automationId ?? null}, 'running', ${start}, ${sql.json(context as any)})
    RETURNING *`;
  await emit({ type: 'flow.started', accountId: account.id, contactId: contact.id, flowId, automationId: ctx.automationId ?? null });
  await executeRun(run!.id);
  return run!.id;
}

async function loadRun(runId: string) {
  const [run] = await sql<RunRow[]>`SELECT * FROM flow_runs WHERE id = ${runId}`;
  if (!run) return null;
  const flow = await getFlow(run.flow_id).catch(() => null);
  if (!flow) return null;
  const contact = await getContact(run.contact_id);
  const account = await getAccount(contact.account_id);
  return { run, flow, contact, account };
}

/** Execute the run from its current node until it must wait or finishes */
export async function executeRun(runId: string): Promise<void> {
  const loaded = await loadRun(runId);
  if (!loaded) return;
  let { run, flow, contact, account } = loaded;
  const graph = flow.graph;
  const ctx: RunContext = { ...(run.context ?? {}) };
  let current: string | null = run.current_node_id;
  let guard = 0;

  const finish = async (status = 'done', error: string | null = null) => {
    await setRun(run.id, { status, current: null, context: ctx, error });
    if (status === 'done') await emit({ type: 'flow.completed', accountId: account.id, contactId: contact.id, flowId: flow.id, automationId: run.automation_id });
  };

  while (current) {
    if (++guard > 60) return finish('failed', 'Too many steps in one go (loop?)');
    const node = graph.nodes.find((n) => n.id === current);
    if (!node) return finish('failed', `Node ${current} not found`);
    ctx.steps = (ctx.steps ?? 0) + 1;
    // reload contact to see latest tags / fields / window
    contact = await getContact(contact.id);

    try {
      switch (node.type) {
        case 'start':
          current = nextTarget(graph, node.id, 'next');
          break;

        case 'end':
          current = null;
          break;

        case 'message': {
          if (isEmptyMessage(node.data)) {
            // A message step with nothing in it yet is skipped instead of failing the run
            current = nextTarget(graph, node.id, 'next');
            break;
          }
          const interactive = (node.data.buttons ?? []).some((b) => b.type === 'postback') ||
            (node.data.quick_replies ?? []).length > 0 ||
            (node.data.cards ?? []).some((c) => (c.buttons ?? []).some((b) => b.type === 'postback'));
          const res = await sendFromFlow(account, contact, flow.id, node.id, node.data, ctx);
          const nxt = nextTarget(graph, node.id, 'next');
          if (res === 'private_reply_sent' && !inWindow(contact)) {
            // Only one message allowed until the user replies or taps a button.
            await setRun(run.id, { status: interactive ? 'waiting_click' : 'waiting_reply', current: nxt, context: ctx });
            return;
          }
          if (!nxt) {
            await setRun(run.id, { status: interactive ? 'waiting_click' : 'done', current: null, context: ctx });
            if (!interactive) await emit({ type: 'flow.completed', accountId: account.id, contactId: contact.id, flowId: flow.id, automationId: run.automation_id });
            return;
          }
          current = nxt;
          break;
        }

        case 'condition': {
          const ok = await evaluateRules(account, contact, node.data.rules, node.data.match, ctx);
          current = nextTarget(graph, node.id, ok ? 'true' : 'false');
          break;
        }

        case 'action': {
          for (const a of node.data.actions) await runAction(account, contact, a, flow.id, ctx);
          current = nextTarget(graph, node.id, 'next');
          break;
        }

        case 'delay': {
          const nxt = nextTarget(graph, node.id, 'next');
          if (!nxt) return finish();
          await setRun(run.id, { status: 'waiting_delay', current: nxt, context: ctx });
          await enqueue('flow.resume', { runId: run.id, expectNode: nxt }, { delayMs: node.data.seconds * 1000 });
          return;
        }

        case 'input': {
          const qrs = node.data.quick_replies ?? [];
          await sendFromFlow(account, contact, flow.id, node.id, { text: node.data.text, quick_replies: qrs }, ctx);
          await setRun(run.id, { status: 'waiting_input', current: node.id, context: { ...ctx, input_attempts: 0 } });
          return;
        }

        case 'randomizer': {
          const tested = await pickSplitBranch(flow.id, node.id, node.data.branches, contact.id, account.id);
          if (tested) {
            ctx.ab_assignment_ids = [...new Set([...(ctx.ab_assignment_ids ?? []), tested.assignmentId])];
            current = nextTarget(graph, node.id, `r:${tested.branchId}`);
            break;
          }
          const total = node.data.branches.reduce((s, b) => s + b.weight, 0) || 1;
          let r = Math.random() * total;
          let chosen = node.data.branches[0]!;
          for (const b of node.data.branches) {
            r -= b.weight;
            if (r <= 0) {
              chosen = b;
              break;
            }
          }
          current = nextTarget(graph, node.id, `r:${chosen.id}`);
          break;
        }

        case 'goto': {
          if (!node.data.flow_id) { current = null; break; } // not set up yet: end here
          await finish();
          await startFlow(node.data.flow_id!, account, contact, { automationId: run.automation_id, trigger: 'goto', commentId: ctx.private_reply_used ? undefined : ctx.comment_id, abAssignmentIds: ctx.ab_assignment_ids });
          return;
        }

        case 'checkout': {
          const productId = node.data.product_id;
          if (!productId) { current = nextTarget(graph, node.id, 'next'); break; } // not set up yet: skip
          const md = await checkoutMessage(account, contact, productId, { text: node.data.text, buttonTitle: node.data.button_title, flowId: flow.id });
          await sendFromFlow(account, contact, flow.id, node.id, md, ctx);
          current = nextTarget(graph, node.id, 'next');
          break;
        }

        case 'webhook': {
          if (!node.data.url) { current = nextTarget(graph, node.id, 'error') ?? nextTarget(graph, node.id, 'next'); break; }
          const ok = await callWebhookNode(account, contact, flow.id, node.id, { ...node.data, url: node.data.url as string }, ctx);
          current = nextTarget(graph, node.id, ok ? 'next' : 'error') ?? (ok ? null : nextTarget(graph, node.id, 'next'));
          break;
        }
      }
    } catch (err: any) {
      if (err instanceof OutsideWindowError) {
        await setRun(run.id, { status: 'waiting_reply', current: node.id, context: ctx, error: 'Outside 24h window' });
        return;
      }
      logger.warn({ err: err.message, run: run.id, node: node.id }, 'flow step failed');
      return finish('failed', String(err?.message ?? err).slice(0, 1000));
    }
  }
  await finish();
}

/** Send a message node's content; handles private-reply mode. */
export function isEmptyMessage(d: MessageData): boolean {
  return !String(d.text ?? '').trim() && !(d.media ?? []).length && !(d.cards ?? []).length && !(d.buttons ?? []).length && !(d.quick_replies ?? []).length;
}

async function sendFromFlow(account: IgAccountRow, contact: ContactRow, flowId: string, nodeId: string, data: MessageData, ctx: RunContext): Promise<'sent' | 'private_reply_sent'> {
  const payloadFor = (b: { id?: string }, kind: 'button' | 'quick_reply') =>
    makePayload(flowId, nodeId, `${kind === 'button' ? 'btn' : 'qr'}:${b.id ?? 'x'}`);
  if (!inWindow(contact) && ctx.comment_id && !ctx.private_reply_used) {
    await sendMessageData(account, contact, data, { source: 'automation', commentId: ctx.comment_id, flowId, abAssignmentIds: ctx.ab_assignment_ids }, payloadFor);
    ctx.private_reply_used = true;
    return 'private_reply_sent';
  }
  await sendMessageData(account, contact, data, { source: 'automation', flowId, abAssignmentIds: ctx.ab_assignment_ids }, payloadFor);
  return 'sent';
}

function cmp(op: string, actual: unknown, expected: string | undefined): boolean {
  const a = actual === undefined || actual === null ? '' : String(actual);
  const e = expected ?? '';
  switch (op) {
    case 'eq': return a.toLowerCase() === e.toLowerCase();
    case 'neq': return a.toLowerCase() !== e.toLowerCase();
    case 'contains': return a.toLowerCase().includes(e.toLowerCase());
    case 'not_contains': return !a.toLowerCase().includes(e.toLowerCase());
    case 'gt': return Number(a) > Number(e);
    case 'lt': return Number(a) < Number(e);
    case 'is_set': return a !== '';
    case 'not_set': return a === '';
    case 'is_true': return actual === true || a === 'true';
    case 'is_false': return !(actual === true || a === 'true');
    default: return false;
  }
}

export async function evaluateRules(account: IgAccountRow, contact: ContactRow, rules: z.infer<typeof ruleSchema>[], match: 'all' | 'any', ctx: RunContext): Promise<boolean> {
  if (!rules.length) return true;
  let tags: string[] | null = null;
  const results: boolean[] = [];
  for (const r of rules) {
    let ok = false;
    switch (r.field) {
      case 'tag': {
        tags ??= (await contactTags(contact.id)).map((t) => t.name.toLowerCase());
        const has = tags.includes((r.value ?? '').toLowerCase());
        ok = r.op === 'not_has' ? !has : has;
        break;
      }
      case 'custom_field':
        ok = cmp(r.op, contact.custom_fields?.[r.key ?? ''], r.value);
        break;
      case 'is_follower':
      case 'is_following': {
        const fresh = await refreshProfile(account, contact, true);
        Object.assign(contact, fresh);
        const v = r.field === 'is_follower' ? fresh.is_follower : fresh.is_following;
        ok = r.op === 'is_false' ? v !== true : v === true;
        break;
      }
      case 'username':
        ok = cmp(r.op, contact.username, r.value);
        break;
      case 'subscribed':
        ok = r.op === 'is_false' ? !contact.subscribed : contact.subscribed;
        break;
      case 'in_window':
        ok = r.op === 'is_false' ? !inWindow(contact) : inWindow(contact);
        break;
    }
    results.push(ok);
  }
  void ctx;
  return match === 'any' ? results.some(Boolean) : results.every(Boolean);
}

async function runAction(account: IgAccountRow, contact: ContactRow, a: z.infer<typeof actionSchema>, flowId: string, ctx: RunContext) {
  const vars = { ...contactVars(contact, account), last_input: String(ctx.last_input ?? '') };
  switch (a.type) {
    case 'add_tag':
      if (a.tag) await addTag(contact, a.tag);
      break;
    case 'remove_tag':
      if (a.tag) await removeTag(contact, a.tag);
      break;
    case 'set_field':
      if (a.key) await setField(contact, a.key, interpolate(a.value ?? '', vars));
      break;
    case 'clear_field':
      if (a.key) await setField(contact, a.key, null);
      break;
    case 'subscribe':
    case 'unsubscribe':
      await sql`UPDATE contacts SET subscribed = ${a.type === 'subscribe'} WHERE id = ${contact.id}`;
      break;
    case 'pause_automation':
      await sql`UPDATE contacts SET automation_paused_until = now() + ${(a.minutes ?? 60) + ' minutes'}::interval WHERE id = ${contact.id}`;
      break;
    case 'resume_automation':
      await sql`UPDATE contacts SET automation_paused_until = NULL WHERE id = ${contact.id}`;
      break;
    case 'notify':
      await emit({ type: 'flow.notify', accountId: account.id, contactId: contact.id, flowId, data: { message: interpolate(a.value ?? '', vars), username: contact.username } });
      break;
  }
}

async function callWebhookNode(
  account: IgAccountRow,
  contact: ContactRow,
  flowId: string,
  nodeId: string,
  data: { url: string; method: 'POST' | 'GET'; headers?: Record<string, string>; save_to_field?: string },
  ctx: RunContext,
): Promise<boolean> {
  try {
    await assertPublicUrl(data.url);
    const tags = (await contactTags(contact.id)).map((t) => t.name);
    const body = {
      account: { id: account.id, ig_id: account.ig_id, username: account.username },
      contact: {
        id: contact.id, igsid: contact.igsid, username: contact.username, name: contact.name,
        custom_fields: contact.custom_fields, tags, is_follower: contact.is_follower,
      },
      flow_id: flowId,
      node_id: nodeId,
      last_input: ctx.last_input ?? null,
      trigger: ctx.trigger ?? null,
    };
    const res = await fetch(data.url, {
      method: data.method,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'igauto-flow/1.0', ...(data.headers ?? {}) },
      body: data.method === 'GET' ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
      redirect: 'manual',
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (data.save_to_field) await setField(contact, data.save_to_field, json?.value ?? text.slice(0, 2000));
    if (json && typeof json === 'object') {
      for (const [k, v] of Object.entries(json.set_fields ?? {})) await setField(contact, k, v);
      for (const t of json.add_tags ?? []) await addTag(contact, String(t));
      for (const t of json.remove_tags ?? []) await removeTag(contact, String(t));
      const msgs: unknown[] = Array.isArray(json.messages) ? json.messages : json.reply ? [json.reply] : [];
      for (const m of msgs.slice(0, 5)) {
        const md: MessageData = typeof m === 'string' ? { text: m } : (messageDataSchema.parse(m) as MessageData);
        const fresh = await getContact(contact.id);
        await sendFromFlow(account, fresh, flowId, nodeId, md, ctx);
      }
    }
    return true;
  } catch (err: any) {
    if (err instanceof OutsideWindowError) throw err;
    logger.warn({ err: err.message, url: data.url }, 'flow webhook failed');
    ctx.last_webhook_error = String(err.message);
    return false;
  }
}

registerJob('flow.resume', async (p: { runId: string; expectNode?: string }) => {
  const [run] = await sql<RunRow[]>`SELECT * FROM flow_runs WHERE id = ${p.runId}`;
  if (!run || run.status !== 'waiting_delay') return;
  if (p.expectNode && run.current_node_id !== p.expectNode) return;
  await setRun(run.id, { status: 'running' });
  await executeRun(run.id);
});

/** A user tapped a button / quick reply that we generated. Returns true if handled. */
export async function handleFlowPayload(account: IgAccountRow, contact: ContactRow, payload: string, title?: string): Promise<boolean> {
  const p = parsePayload(payload);
  if (!p) return false;
  const flow = await getFlow(p.flowId).catch(() => null);
  if (!flow || flow.workspace_id !== account.workspace_id) return true; // stale or foreign button; ignore
  await emit({ type: 'flow.button_clicked', accountId: account.id, contactId: contact.id, flowId: flow.id, data: { node_id: p.nodeId, handle: p.handle, title } });
  const target = nextTarget(flow.graph, p.nodeId, p.handle);
  // Reuse the run that is waiting on this flow, if any
  const [waiting] = await sql<RunRow[]>`
    SELECT * FROM flow_runs WHERE contact_id = ${contact.id} AND flow_id = ${flow.id}
      AND status IN ('waiting_click','waiting_reply','waiting_input') ORDER BY updated_at DESC LIMIT 1`;
  if (!target) {
    if (waiting) await setRun(waiting.id, { status: 'done', current: null });
    return true;
  }
  if (waiting) {
    const ctx = { ...waiting.context, last_input: title ?? waiting.context.last_input };
    await setRun(waiting.id, { status: 'running', current: target, context: ctx });
    await executeRun(waiting.id);
  } else {
    const [run] = await sql<RunRow[]>`
      INSERT INTO flow_runs (flow_id, contact_id, status, current_node_id, context)
      VALUES (${flow.id}, ${contact.id}, 'running', ${target}, ${sql.json({ trigger: 'button', last_input: title ?? null, steps: 0 } as any)})
      RETURNING *`;
    await executeRun(run!.id);
  }
  return true;
}

function validateInput(kind: string, v: string): boolean {
  const s = v.trim();
  switch (kind) {
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
    case 'phone': return /^\+?[0-9 ()-]{6,20}$/.test(s);
    case 'number': return s !== '' && !Number.isNaN(Number(s.replace(',', '.')));
    case 'url': return /^https?:\/\/\S+\.\S+/.test(s);
    default: return s.length > 0;
  }
}

/** If the contact has a run waiting for typed input, consume the message. Returns true if consumed. */
export async function handleWaitingInput(account: IgAccountRow, contact: ContactRow, text: string): Promise<boolean> {
  const [run] = await sql<RunRow[]>`
    SELECT * FROM flow_runs WHERE contact_id = ${contact.id} AND status = 'waiting_input'
      AND updated_at > now() - interval '7 days' ORDER BY updated_at DESC LIMIT 1`;
  if (!run) return false;
  const flow = await getFlow(run.flow_id).catch(() => null);
  const node = flow?.graph.nodes.find((n) => n.id === run.current_node_id);
  if (!flow || !node || node.type !== 'input') {
    await setRun(run.id, { status: 'cancelled' });
    return false;
  }
  const ctx = { ...run.context };
  if (!validateInput(node.data.validation, text)) {
    const attempts = Number(ctx.input_attempts ?? 0) + 1;
    ctx.input_attempts = attempts;
    if (attempts >= 3) {
      await setRun(run.id, { status: 'failed', error: 'Input validation failed 3 times', context: ctx });
      return true;
    }
    await setRun(run.id, { context: ctx });
    await sendFromFlow(account, contact, flow.id, node.id, { text: node.data.invalid_text || 'Sorry, that does not look right. Please try again.' }, ctx);
    return true;
  }
  await setField(contact, node.data.field_key, text.trim());
  ctx.last_input = text.trim();
  const nxt = nextTarget(flow.graph, node.id, 'next');
  if (!nxt) {
    await setRun(run.id, { status: 'done', current: null, context: ctx });
    return true;
  }
  await setRun(run.id, { status: 'running', current: nxt, context: ctx });
  await executeRun(run.id);
  return true;
}

/** Resume runs that were paused because the 24h window was closed (e.g. after a private reply). */
export async function resumeWaitingReply(contact: ContactRow): Promise<boolean> {
  const runs = await sql<RunRow[]>`
    SELECT * FROM flow_runs WHERE contact_id = ${contact.id} AND status = 'waiting_reply' AND current_node_id IS NOT NULL
      AND updated_at > now() - interval '7 days' ORDER BY updated_at DESC LIMIT 1`;
  if (!runs[0]) return false;
  await setRun(runs[0].id, { status: 'running' });
  await executeRun(runs[0].id);
  return true;
}

export async function listRuns(opts: { flowId?: string; contactId?: string; limit?: number }) {
  return sql`
    SELECT r.*, f.name AS flow_name, c.username
    FROM flow_runs r JOIN flows f ON f.id = r.flow_id JOIN contacts c ON c.id = r.contact_id
    WHERE (${opts.flowId ?? null}::uuid IS NULL OR r.flow_id = ${opts.flowId ?? null}::uuid)
      AND (${opts.contactId ?? null}::uuid IS NULL OR r.contact_id = ${opts.contactId ?? null}::uuid)
      AND ${inWs('f.workspace_id')}
    ORDER BY r.created_at DESC LIMIT ${Math.min(opts.limit ?? 50, 200)}`;
}

export async function flowStats(flowId: string) {
  await getFlow(flowId);
  const [s] = await sql`
    SELECT
      count(*)::int AS runs,
      count(*) FILTER (WHERE status = 'done')::int AS completed,
      count(*) FILTER (WHERE status = 'failed')::int AS failed,
      count(*) FILTER (WHERE status LIKE 'waiting%')::int AS waiting
    FROM flow_runs WHERE flow_id = ${flowId}`;
  const clicks = await sql`
    SELECT data->>'node_id' AS node_id, data->>'handle' AS handle, count(*)::int AS clicks
    FROM events WHERE flow_id = ${flowId} AND type = 'flow.button_clicked'
    GROUP BY 1, 2`;
  const sent = await sql`
    SELECT count(*)::int AS sent FROM events WHERE flow_id = ${flowId} AND type = 'message.sent'`;
  return { ...s, messages_sent: sent[0]?.sent ?? 0, clicks };
}
