import crypto from 'node:crypto';
import { z } from 'zod';
import { sql } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { inWs, requireWs } from '../context.js';
import { emit } from './events.js';
import type { RenderedPart } from './messaging.js';

/**
 * A/B tests.
 *  - automation tests: people who trigger an automation are split between versions (A = what the automation sends now).
 *    A version can change the DM (inline message or another flow) and, for comment triggers, the public reply.
 *  - flow_split tests: a randomizer step of a flow; each branch is a version.
 * Each person stays on the version they first got. Link buttons in test messages go through /go/<code> so taps are counted.
 * Results per version: reached, link clicks, replies (within 24h), buyers and revenue (paid within 7 days).
 */

export const GOALS = ['clicks', 'replies', 'sales', 'revenue'] as const;
export type Goal = (typeof GOALS)[number];
export const GOAL_LABELS: Record<Goal, string> = {
  clicks: 'link clicks',
  replies: 'replies',
  sales: 'sales',
  revenue: 'revenue per person',
};
const KEYS = ['A', 'B', 'C', 'D'];
export const REPLY_WINDOW_HOURS = 24;
export const SALE_WINDOW_DAYS = 7;

export interface TestRow {
  id: string;
  workspace_id: string;
  name: string;
  kind: 'automation' | 'flow_split';
  automation_id: string | null;
  flow_id: string | null;
  node_id: string | null;
  status: 'running' | 'paused' | 'completed';
  goal: Goal;
  min_sends: number;
  confidence: number;
  auto_apply: boolean;
  winner_variant_id: string | null;
  winner_found_at: Date | null;
  end_reason: string | null;
  started_at: Date;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface VariantRow {
  id: string;
  test_id: string;
  key: string;
  name: string;
  position: number;
  weight: number;
  message: any | null;
  flow_id: string | null;
  public_replies: string[] | null;
  branch_id: string | null;
}

// ---------------------------------------------------------------- input schemas

const variantInput = z
  .object({
    id: z.string().uuid().optional(),
    name: z.string().max(60).optional(),
    weight: z.number().int().min(0).max(100).optional(),
    message: z.any().nullable().optional(),
    flow_id: z.string().uuid().nullable().optional(),
    public_replies: z.array(z.string().trim().min(1).max(300)).max(20).nullable().optional(),
  })
  .strict();

const settingsInput = {
  name: z.string().trim().min(1).max(120).optional(),
  goal: z.enum(GOALS).optional(),
  min_sends: z.number().int().min(10).max(100000).optional(),
  confidence: z.union([z.literal(0.9), z.literal(0.95), z.literal(0.99)]).optional(),
  auto_apply: z.boolean().optional(),
};

export const createTestSchema = z
  .object({
    ...settingsInput,
    automation_id: z.string().uuid().optional(),
    flow_id: z.string().uuid().optional(),
    node_id: z.string().min(1).max(100).optional(),
    variants: z.array(variantInput).max(4).optional(),
    paused: z.boolean().optional(),
  })
  .strict();

export const updateTestSchema = z
  .object({
    ...settingsInput,
    variants: z.array(variantInput.extend({ id: z.string().uuid() })).max(4).optional(),
  })
  .strict();

// ---------------------------------------------------------------- helpers

async function loadAutomation(id: string, ws: string) {
  const [a] = await sql<any[]>`SELECT * FROM automations WHERE id = ${id} AND workspace_id = ${ws}`;
  if (!a) throw new HttpError(404, 'Automation not found');
  return a;
}

async function loadFlow(id: string, ws: string) {
  const [f] = await sql<any[]>`SELECT * FROM flows WHERE id = ${id} AND workspace_id = ${ws}`;
  if (!f) throw new HttpError(404, 'Flow not found');
  return f;
}

function randomizerNode(flow: any, nodeId: string) {
  const n = (flow.graph?.nodes ?? []).find((x: any) => x.id === nodeId);
  if (!n || n.type !== 'randomizer') throw new HttpError(400, 'That step is not a split (randomizer) step of the flow');
  return n as { id: string; type: 'randomizer'; data: { branches: { id: string; weight: number }[] } };
}

const COMMENT_TRIGGERS = ['comment', 'live_comment'];

/** Check one version's content against the automation it belongs to. Returns the cleaned values. */
async function cleanVariantContent(automation: any, v: z.infer<typeof variantInput>, ws: string) {
  const { messageDataSchema } = await import('./flows.js');
  let message: any = null;
  if (v.message !== undefined && v.message !== null) {
    const p = messageDataSchema.safeParse(v.message);
    if (!p.success) throw new HttpError(400, 'Invalid message in a version', p.error.issues.slice(0, 5));
    const m = p.data;
    const hasPostback = (m.buttons ?? []).some((b) => b.type === 'postback') || (m.cards ?? []).some((c) => (c.buttons ?? []).some((b) => b.type === 'postback'));
    if (hasPostback) throw new HttpError(400, 'A version message supports link buttons only. Use a flow for tap-to-continue buttons.');
    const { isEmptyMessage } = await import('./flows.js');
    if (!isEmptyMessage(m as any)) message = m;
  }
  let flowId: string | null = null;
  if (v.flow_id) {
    await loadFlow(v.flow_id, ws);
    flowId = v.flow_id;
  }
  if (message && flowId) throw new HttpError(400, 'A version sends either a message or a flow, not both');
  let replies: string[] | null = null;
  if (v.public_replies && v.public_replies.length) {
    if (!COMMENT_TRIGGERS.includes(automation.trigger_type)) throw new HttpError(400, 'Public replies can only be tested on comment automations');
    replies = v.public_replies;
  }
  if ((message || flowId) && automation.trigger_type !== 'ice_breaker' && COMMENT_TRIGGERS.includes(automation.trigger_type) && automation.config?.dm_enabled === false) {
    throw new HttpError(400, 'This automation does not send a DM, so only the public reply can be tested');
  }
  return { message, flow_id: flowId, public_replies: replies };
}

function sameContent(a: { message: any; flow_id: string | null; public_replies: string[] | null }, b: typeof a) {
  return JSON.stringify(a.message) === JSON.stringify(b.message) && a.flow_id === b.flow_id && JSON.stringify(a.public_replies) === JSON.stringify(b.public_replies);
}

// ---------------------------------------------------------------- CRUD

export async function listTests() {
  const rows = await sql<any[]>`
    SELECT t.*, a.name AS automation_name, a.trigger_type, f.name AS flow_name,
      (SELECT count(*)::int FROM ab_variants v WHERE v.test_id = t.id) AS variant_count,
      (SELECT count(*)::int FROM ab_assignments s WHERE s.test_id = t.id AND s.sent_at IS NOT NULL) AS reached
    FROM ab_tests t
    LEFT JOIN automations a ON a.id = t.automation_id
    LEFT JOIN flows f ON f.id = t.flow_id
    WHERE ${inWs('t.workspace_id')}
    ORDER BY (t.status = 'completed'), t.created_at DESC`;
  const out = [];
  for (const r of rows) {
    const res = await results(r.id);
    out.push({ ...publicTest(r), automation_name: r.automation_name, trigger_type: r.trigger_type, flow_name: r.flow_name, variant_count: r.variant_count, reached: r.reached, verdict: res.verdict });
  }
  return out;
}

function publicTest(t: TestRow) {
  return {
    id: t.id,
    name: t.name,
    kind: t.kind,
    automation_id: t.automation_id,
    flow_id: t.flow_id,
    node_id: t.node_id,
    status: t.status,
    goal: t.goal,
    min_sends: t.min_sends,
    confidence: Number(t.confidence),
    auto_apply: t.auto_apply,
    winner_variant_id: t.winner_variant_id,
    winner_found_at: t.winner_found_at,
    end_reason: t.end_reason,
    started_at: t.started_at,
    completed_at: t.completed_at,
    created_at: t.created_at,
  };
}

export async function getTestRow(id: string): Promise<TestRow> {
  const [t] = await sql<TestRow[]>`SELECT * FROM ab_tests WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!t) throw new HttpError(404, 'A/B test not found');
  return t;
}

async function variantsOf(testId: string) {
  return sql<VariantRow[]>`SELECT * FROM ab_variants WHERE test_id = ${testId} ORDER BY position, key`;
}

/** A test with its versions, what each version sends, and the results so far. */
export async function getTest(id: string) {
  const t = await getTestRow(id);
  const variants = await variantsOf(t.id);
  let target: any = {};
  if (t.kind === 'automation') {
    const [a] = await sql<any[]>`SELECT a.id, a.name, a.trigger_type, a.flow_id, a.config, f.name AS flow_name FROM automations a LEFT JOIN flows f ON f.id = a.flow_id WHERE a.id = ${t.automation_id}`;
    target = { automation: a ?? null };
  } else {
    const [f] = await sql<any[]>`SELECT id, name, graph FROM flows WHERE id = ${t.flow_id}`;
    const node = f?.graph?.nodes?.find((n: any) => n.id === t.node_id);
    target = { flow: f ? { id: f.id, name: f.name } : null, node_exists: node?.type === 'randomizer', branches: node?.type === 'randomizer' ? node.data.branches : [] };
  }
  const flowIds = variants.map((v) => v.flow_id).filter(Boolean) as string[];
  const flowNames = flowIds.length ? await sql<{ id: string; name: string }[]>`SELECT id, name FROM flows WHERE id = ANY(${flowIds})` : [];
  const res = await results(t.id, t, variants);
  return {
    ...publicTest(t),
    ...target,
    variants: variants.map((v) => ({
      id: v.id,
      key: v.key,
      name: v.name,
      weight: v.weight,
      message: v.message,
      flow_id: v.flow_id,
      flow_name: flowNames.find((f) => f.id === v.flow_id)?.name ?? null,
      public_replies: v.public_replies,
      branch_id: v.branch_id,
      same_as_automation: t.kind === 'automation' && !v.message && !v.flow_id && !v.public_replies,
    })),
    results: res,
  };
}

export async function createTest(raw: unknown) {
  const parsed = createTestSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'Invalid A/B test', parsed.error.issues.slice(0, 10));
  const i = parsed.data;
  const ws = requireWs();
  if (!!i.automation_id === !!i.flow_id) throw new HttpError(400, 'Pick an automation, or a flow and its split step');

  const settings = {
    goal: i.goal ?? 'clicks',
    min_sends: i.min_sends ?? 100,
    confidence: i.confidence ?? 0.95,
    auto_apply: i.auto_apply ?? false,
  };

  if (i.automation_id) {
    const a = await loadAutomation(i.automation_id, ws);
    const open = await sql`SELECT 1 FROM ab_tests WHERE automation_id = ${a.id} AND status <> 'completed'`;
    if (open.length) throw new HttpError(409, 'This automation already has an A/B test running. End it before starting another.');
    const input = i.variants ?? [];
    if (input.length < 2) throw new HttpError(400, 'Add at least two versions (A is what the automation sends now)');
    type Clean = { message: any; flow_id: string | null; public_replies: string[] | null; name: string; weight: number };
    const cleaned: Clean[] = [];
    for (const v of input) cleaned.push({ ...(await cleanVariantContent(a, v, ws)), name: v.name?.trim() ?? '', weight: v.weight ?? 50 });
    if (cleaned.every((c) => c.weight === 0)) throw new HttpError(400, 'At least one version needs a share above 0%');
    for (let x = 0; x < cleaned.length; x++)
      for (let y = x + 1; y < cleaned.length; y++)
        if (sameContent(cleaned[x]!, cleaned[y]!)) throw new HttpError(400, `Versions ${KEYS[x]} and ${KEYS[y]} are the same. Change what one of them sends.`);
    const name = i.name ?? `${a.name}: A/B test`;
    return sql.begin(async (tx) => {
      const [t] = await tx<TestRow[]>`
        INSERT INTO ab_tests (workspace_id, name, kind, automation_id, status, goal, min_sends, confidence, auto_apply)
        VALUES (${ws}, ${name}, 'automation', ${a.id}, ${i.paused ? 'paused' : 'running'}, ${settings.goal}, ${settings.min_sends}, ${settings.confidence}, ${settings.auto_apply})
        RETURNING *`;
      for (let n = 0; n < cleaned.length; n++) {
        const c = cleaned[n]!;
        await tx`
          INSERT INTO ab_variants (test_id, key, name, position, weight, message, flow_id, public_replies)
          VALUES (${t!.id}, ${KEYS[n]!}, ${c.name}, ${n}, ${c.weight}, ${c.message ? tx.json(c.message) : null}, ${c.flow_id}, ${c.public_replies})`;
      }
      return t!;
    }).then((t) => getTest(t.id));
  }

  // flow split
  if (!i.node_id) throw new HttpError(400, 'Pick the split step of the flow');
  const f = await loadFlow(i.flow_id!, ws);
  const node = randomizerNode(f, i.node_id);
  if (node.data.branches.length < 2) throw new HttpError(400, 'The split step needs at least two branches');
  if (node.data.branches.length > 4) throw new HttpError(400, 'An A/B test can compare up to four branches');
  const open = await sql`SELECT 1 FROM ab_tests WHERE flow_id = ${f.id} AND node_id = ${node.id} AND kind = 'flow_split' AND status <> 'completed'`;
  if (open.length) throw new HttpError(409, 'This split step already has an A/B test running');
  const names = i.variants ?? [];
  const name = i.name ?? `${f.name}: split test`;
  return sql.begin(async (tx) => {
    const [t] = await tx<TestRow[]>`
      INSERT INTO ab_tests (workspace_id, name, kind, flow_id, node_id, status, goal, min_sends, confidence, auto_apply)
      VALUES (${ws}, ${name}, 'flow_split', ${f.id}, ${node.id}, ${i.paused ? 'paused' : 'running'}, ${settings.goal}, ${settings.min_sends}, ${settings.confidence}, ${settings.auto_apply})
      RETURNING *`;
    for (let n = 0; n < node.data.branches.length; n++) {
      const b = node.data.branches[n]!;
      await tx`
        INSERT INTO ab_variants (test_id, key, name, position, weight, branch_id)
        VALUES (${t!.id}, ${KEYS[n]!}, ${names[n]?.name?.trim() ?? ''}, ${n}, ${Math.round(b.weight)}, ${b.id})`;
    }
    return t!;
  }).then((t) => getTest(t.id));
}

export async function updateTest(id: string, raw: unknown) {
  const t = await getTestRow(id);
  const parsed = updateTestSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'Invalid A/B test', parsed.error.issues.slice(0, 10));
  const i = parsed.data;
  if (t.status === 'completed' && (i.variants || i.goal || i.min_sends || i.confidence || i.auto_apply !== undefined)) {
    throw new HttpError(409, 'This test has ended. Start a new test to try other versions.');
  }
  await sql`
    UPDATE ab_tests SET name = ${i.name ?? t.name}, goal = ${i.goal ?? t.goal}, min_sends = ${i.min_sends ?? t.min_sends},
      confidence = ${i.confidence ?? Number(t.confidence)}, auto_apply = ${i.auto_apply ?? t.auto_apply}, updated_at = now()
    WHERE id = ${t.id}`;
  if (i.variants?.length) {
    const current = await variantsOf(t.id);
    const [{ reached }] = await sql<{ reached: number }[]>`SELECT count(*)::int AS reached FROM ab_assignments WHERE test_id = ${t.id} AND sent_at IS NOT NULL`;
    const automation = t.kind === 'automation' ? await loadAutomation(t.automation_id!, t.workspace_id) : null;
    type Next = { cur: VariantRow; content: { message: any; flow_id: string | null; public_replies: string[] | null }; name: string; weight: number };
    const next: Next[] = [];
    for (const v of i.variants) {
      const cur = current.find((c) => c.id === v.id);
      if (!cur) throw new HttpError(400, 'Unknown version');
      const contentGiven = v.message !== undefined || v.flow_id !== undefined || v.public_replies !== undefined;
      let content = { message: cur.message, flow_id: cur.flow_id, public_replies: cur.public_replies };
      if (contentGiven) {
        if (t.kind !== 'automation') throw new HttpError(400, 'Change what a branch sends in the flow editor');
        const merged = {
          message: v.message !== undefined ? v.message : cur.message,
          flow_id: v.flow_id !== undefined ? v.flow_id : cur.flow_id,
          public_replies: v.public_replies !== undefined ? v.public_replies : cur.public_replies,
        };
        content = await cleanVariantContent(automation, merged, t.workspace_id);
        if (!sameContent(content, { message: cur.message, flow_id: cur.flow_id, public_replies: cur.public_replies }) && reached > 0) {
          throw new HttpError(409, 'People have already got these versions, so changing what one sends would mix up the results. Change the share or name, or end this test and start a new one.');
        }
      }
      next.push({ cur, content, name: v.name?.trim() ?? cur.name, weight: v.weight ?? cur.weight });
    }
    const all = current.map((c) => next.find((n) => n.cur.id === c.id) ?? { cur: c, content: { message: c.message, flow_id: c.flow_id, public_replies: c.public_replies }, name: c.name, weight: c.weight });
    if (all.every((x) => x.weight === 0)) throw new HttpError(400, 'At least one version needs a share above 0%');
    if (t.kind === 'automation') {
      for (let x = 0; x < all.length; x++)
        for (let y = x + 1; y < all.length; y++)
          if (sameContent(all[x]!.content, all[y]!.content)) throw new HttpError(400, `Versions ${all[x]!.cur.key} and ${all[y]!.cur.key} are the same`);
    }
    for (const n of next) {
      await sql`
        UPDATE ab_variants SET name = ${n.name}, weight = ${t.kind === 'automation' ? n.weight : n.cur.weight},
          message = ${n.content.message ? sql.json(n.content.message) : null}, flow_id = ${n.content.flow_id}, public_replies = ${n.content.public_replies}
        WHERE id = ${n.cur.id}`;
    }
  }
  return getTest(t.id);
}

export async function setStatus(id: string, status: 'running' | 'paused') {
  const t = await getTestRow(id);
  if (t.status === 'completed') throw new HttpError(409, 'This test has ended');
  await sql`UPDATE ab_tests SET status = ${status}, updated_at = now() WHERE id = ${t.id}`;
  return getTest(t.id);
}

export async function deleteTest(id: string) {
  const t = await getTestRow(id);
  await sql`DELETE FROM ab_tests WHERE id = ${t.id}`;
}

/** End a test. With a version: that version becomes what the automation (or the split step) sends from now on. */
export async function endTest(id: string, opts: { variantId?: string | null; reason?: string } = {}) {
  const t = await getTestRow(id);
  if (t.status === 'completed') throw new HttpError(409, 'This test has already ended');
  let variant: VariantRow | undefined;
  if (opts.variantId) {
    variant = (await variantsOf(t.id)).find((v) => v.id === opts.variantId);
    if (!variant) throw new HttpError(404, 'Version not found');
    await applyVariant(t, variant);
  }
  const reason = opts.reason ?? (variant ? `Version ${variant.key} applied` : 'Ended without changing anything');
  await sql`
    UPDATE ab_tests SET status = 'completed', completed_at = now(), winner_variant_id = ${variant?.id ?? null},
      end_reason = ${reason}, updated_at = now()
    WHERE id = ${t.id}`;
  await emit({
    type: 'ab_test.completed',
    workspaceId: t.workspace_id,
    automationId: t.automation_id,
    flowId: t.flow_id,
    data: { test_id: t.id, name: t.name, winner: variant ? { id: variant.id, key: variant.key, name: variant.name } : null, reason },
  });
  return getTest(t.id);
}

/** Make a version permanent: copy it into the automation, or send everyone down its branch of the split step. */
async function applyVariant(t: TestRow, v: VariantRow) {
  if (t.kind === 'automation') {
    const [a] = await sql<any[]>`SELECT * FROM automations WHERE id = ${t.automation_id}`;
    if (!a) throw new HttpError(404, 'The automation of this test no longer exists');
    const cfg = { ...(a.config ?? {}) };
    let flowId: string | null = a.flow_id;
    if (v.flow_id) {
      const [f] = await sql`SELECT 1 FROM flows WHERE id = ${v.flow_id} AND workspace_id = ${t.workspace_id}`;
      if (!f) throw new HttpError(409, `The flow of version ${v.key} was deleted, so it cannot be applied`);
      flowId = v.flow_id;
    } else if (v.message) {
      flowId = null;
      cfg.message = v.message;
    }
    if (v.public_replies?.length) {
      cfg.public_replies = v.public_replies;
      cfg.public_reply_enabled = true;
    }
    await sql`UPDATE automations SET config = ${sql.json(cfg)}, flow_id = ${flowId}, updated_at = now() WHERE id = ${a.id}`;
    return;
  }
  const [f] = await sql<any[]>`SELECT * FROM flows WHERE id = ${t.flow_id}`;
  const node = f?.graph?.nodes?.find((n: any) => n.id === t.node_id);
  if (!f || node?.type !== 'randomizer') throw new HttpError(409, 'The split step of this test is no longer in the flow');
  if (!node.data.branches.some((b: any) => b.id === v.branch_id)) throw new HttpError(409, `Branch ${v.key} is no longer in the split step`);
  const graph = {
    ...f.graph,
    nodes: f.graph.nodes.map((n: any) =>
      n.id === node.id ? { ...n, data: { ...n.data, branches: n.data.branches.map((b: any) => ({ ...b, weight: b.id === v.branch_id ? 100 : 0 })) } } : n,
    ),
  };
  await sql`UPDATE flows SET graph = ${sql.json(graph)}, updated_at = now() WHERE id = ${f.id}`;
}

// ---------------------------------------------------------------- runtime: splitting people

export async function runningTestForAutomation(automationId: string): Promise<{ test: TestRow; variants: VariantRow[] } | null> {
  const [t] = await sql<TestRow[]>`SELECT * FROM ab_tests WHERE automation_id = ${automationId} AND status = 'running' LIMIT 1`;
  if (!t) return null;
  const variants = await variantsOf(t.id);
  if (variants.length < 2) return null;
  return { test: t, variants };
}

function pickWeighted<T extends { weight: number }>(items: T[]): T | null {
  const live = items.filter((i) => i.weight > 0);
  const total = live.reduce((s, i) => s + i.weight, 0);
  if (!live.length || total <= 0) return null;
  let r = crypto.randomInt(0, 1_000_000) / 1_000_000 * total;
  for (const i of live) {
    r -= i.weight;
    if (r < 0) return i;
  }
  return live[live.length - 1]!;
}

export interface Assignment {
  id: string;
  variant: VariantRow;
}

/** The version this person is on. People keep their version; new people are split by the versions' shares. */
export async function assign(test: TestRow, variants: VariantRow[], contactId: string, accountId: string | null, weights?: Map<string, number>): Promise<Assignment | null> {
  const [existing] = await sql<{ id: string; variant_id: string }[]>`SELECT id, variant_id FROM ab_assignments WHERE test_id = ${test.id} AND contact_id = ${contactId}`;
  if (existing) {
    const v = variants.find((x) => x.id === existing.variant_id);
    return v ? { id: existing.id, variant: v } : null;
  }
  const pool = variants.map((v) => ({ v, weight: weights ? (weights.get(v.id) ?? 0) : v.weight }));
  const chosen = pickWeighted(pool);
  if (!chosen) return null;
  const [row] = await sql<{ id: string; variant_id: string }[]>`
    INSERT INTO ab_assignments (test_id, variant_id, contact_id, account_id)
    VALUES (${test.id}, ${chosen.v.id}, ${contactId}, ${accountId})
    ON CONFLICT (test_id, contact_id) DO NOTHING RETURNING id, variant_id`;
  if (row) return { id: row.id, variant: chosen.v };
  const [again] = await sql<{ id: string; variant_id: string }[]>`SELECT id, variant_id FROM ab_assignments WHERE test_id = ${test.id} AND contact_id = ${contactId}`;
  const v = again ? variants.find((x) => x.id === again.variant_id) : undefined;
  return again && v ? { id: again.id, variant: v } : null;
}

/** Version for an automation run, or null when the automation has no running test. */
export async function assignForAutomation(automationId: string, contactId: string, accountId: string): Promise<Assignment | null> {
  const r = await runningTestForAutomation(automationId);
  if (!r) return null;
  return assign(r.test, r.variants, contactId, accountId);
}

/** Branch for a randomizer step that has a running test (sticky per person), or null to pick at random as usual. */
export async function pickSplitBranch(
  flowId: string,
  nodeId: string,
  branches: { id: string; weight: number }[],
  contactId: string,
  accountId: string,
): Promise<{ branchId: string; assignmentId: string } | null> {
  const [t] = await sql<TestRow[]>`SELECT * FROM ab_tests WHERE flow_id = ${flowId} AND node_id = ${nodeId} AND kind = 'flow_split' AND status = 'running' LIMIT 1`;
  if (!t) return null;
  const variants = (await variantsOf(t.id)).filter((v) => branches.some((b) => b.id === v.branch_id));
  if (variants.length < 2) return null;
  const weights = new Map(variants.map((v) => [v.id, branches.find((b) => b.id === v.branch_id)!.weight]));
  const a = await assign(t, variants, contactId, accountId, weights);
  if (!a?.variant.branch_id) return null;
  return { branchId: a.variant.branch_id, assignmentId: a.id };
}

// ---------------------------------------------------------------- runtime: tracking

/** A message of the test reached the person (or a public reply was posted for them). */
export async function markSent(ids: string[] | undefined | null) {
  if (!ids?.length) return;
  await sql`
    UPDATE ab_assignments SET sent_at = coalesce(sent_at, now()), last_sent_at = now()
    WHERE id = ANY(${ids}) AND test_id IN (SELECT id FROM ab_tests WHERE status <> 'completed')`;
}

/** The person wrote back or tapped a button: counts for versions they got a message of in the last 24 hours. */
export async function recordReply(contactId: string) {
  await sql`
    UPDATE ab_assignments SET replied_at = now()
    WHERE contact_id = ${contactId} AND replied_at IS NULL AND last_sent_at IS NOT NULL
      AND last_sent_at > now() - ${REPLY_WINDOW_HOURS + ' hours'}::interval
      AND test_id IN (SELECT id FROM ab_tests WHERE status <> 'completed')`;
}

/** A paid order: credit the versions the buyer got a message of in the 7 days before. */
export async function attributeOrder(orderId: string, contactId: string | null) {
  if (!contactId) return;
  await sql`
    INSERT INTO ab_conversions (order_id, assignment_id)
    SELECT ${orderId}, s.id FROM ab_assignments s JOIN ab_tests t ON t.id = s.test_id
    WHERE s.contact_id = ${contactId} AND t.status <> 'completed' AND s.sent_at IS NOT NULL
      AND s.last_sent_at > now() - ${SALE_WINDOW_DAYS + ' days'}::interval
    ON CONFLICT DO NOTHING`;
}

function newCode() {
  // 12 letters and digits: short enough for a button, too many to guess
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 12; i++) s += alphabet[crypto.randomInt(0, alphabet.length)];
  return s;
}

export function trackedUrl(code: string) {
  return `${config.publicUrl}/go/${code}`;
}

/** Point the link buttons and cards of rendered messages at counted /go/ links for these assignments. */
export async function trackLinks(parts: RenderedPart[], ids: string[]) {
  if (!ids.length) return;
  const cache = new Map<string, string>();
  const wrap = async (url: unknown): Promise<unknown> => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.startsWith(`${config.publicUrl}/go/`)) return url;
    const hit = cache.get(url);
    if (hit) return hit;
    const code = newCode();
    await sql`INSERT INTO ab_links (code, assignment_ids, url) VALUES (${code}, ${ids}, ${url.slice(0, 4000)})`;
    const t = trackedUrl(code);
    cache.set(url, t);
    return t;
  };
  for (const p of parts) {
    const payload = p.message?.attachment?.payload;
    if (!payload || p.message?.attachment?.type !== 'template') continue;
    for (const b of payload.buttons ?? []) if (b.type === 'web_url') b.url = await wrap(b.url);
    for (const el of payload.elements ?? []) {
      if (el.default_action?.type === 'web_url') el.default_action.url = await wrap(el.default_action.url);
      for (const b of el.buttons ?? []) if (b.type === 'web_url') b.url = await wrap(b.url);
    }
  }
}

const BOT_UA = /(facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|whatsapp|telegrambot|slackbot|discordbot|twitterbot|linkedinbot|googlebot|bingbot|preview|crawler|spider|bot\b)/i;

/** /go/<code>: count the tap (unless a link-preview robot fetched it) and return where to forward. */
export async function resolveClick(code: string, opts: { userAgent?: string; method?: string }): Promise<string | null> {
  if (!/^[A-Za-z0-9]{8,32}$/.test(code)) return null;
  const [l] = await sql<{ url: string; assignment_ids: string[] }[]>`SELECT url, assignment_ids FROM ab_links WHERE code = ${code}`;
  if (!l) return null;
  const counts = (opts.method ?? 'GET') === 'GET' && !BOT_UA.test(opts.userAgent ?? '');
  if (counts) {
    const live = await sql`SELECT 1 FROM ab_assignments s JOIN ab_tests t ON t.id = s.test_id WHERE s.id = ANY(${l.assignment_ids}) AND t.status <> 'completed' LIMIT 1`;
    if (live.length) {
      await sql`UPDATE ab_links SET clicks = clicks + 1, first_clicked_at = coalesce(first_clicked_at, now()), last_clicked_at = now() WHERE code = ${code}`;
    }
  }
  return l.url;
}

// ---------------------------------------------------------------- results and the winner

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, error below 1.5e-7). */
export function normCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

/** Confidence that a beats b, for rates (two-proportion z-test, one-sided). */
export function rateConfidence(xa: number, na: number, xb: number, nb: number): number {
  if (!na || !nb) return 0.5;
  const pa = xa / na;
  const pb = xb / nb;
  const p = (xa + xb) / (na + nb);
  const se = Math.sqrt(p * (1 - p) * (1 / na + 1 / nb));
  if (se === 0) return 0.5;
  return normCdf((pa - pb) / se);
}

/** Confidence that a's mean beats b's (Welch, normal approximation). */
export function meanConfidence(ma: number, va: number, na: number, mb: number, vb: number, nb: number): number {
  if (na < 2 || nb < 2) return 0.5;
  const se = Math.sqrt(va / na + vb / nb);
  if (se === 0) return ma === mb ? 0.5 : ma > mb ? 0.9999 : 0.0001;
  return normCdf((ma - mb) / se);
}

export interface VariantResult {
  id: string;
  key: string;
  name: string;
  weight: number;
  assigned: number;
  reached: number;
  clicked: number;
  clicks: number;
  replied: number;
  buyers: number;
  orders: number;
  revenue: number;
  click_rate: number;
  reply_rate: number;
  sale_rate: number;
  revenue_per_person: number;
  /** confidence that the leading version beats this one (null for the leader itself) */
  leader_beats_this: number | null;
  is_leader: boolean;
}

export interface Verdict {
  state: 'no_data' | 'collecting' | 'too_close' | 'winner' | 'ended';
  leader_variant_id: string | null;
  leader_key: string | null;
  confidence: number | null;
  /** people each version still needs before a winner can be called */
  needed: number;
  summary: string;
}

function metricOf(r: VariantResult, goal: Goal) {
  return goal === 'clicks' ? r.click_rate : goal === 'replies' ? r.reply_rate : goal === 'sales' ? r.sale_rate : r.revenue_per_person;
}

export async function results(testId: string, testRow?: TestRow, variantRows?: VariantRow[]) {
  const t = testRow ?? (await sql<TestRow[]>`SELECT * FROM ab_tests WHERE id = ${testId}`)[0]!;
  const variants = variantRows ?? (await variantsOf(testId));
  const rows = await sql<any[]>`
    WITH per AS (
      SELECT s.id, s.variant_id, s.sent_at IS NOT NULL AS reached, s.replied_at IS NOT NULL AS replied,
        coalesce((SELECT sum(l.clicks) FROM ab_links l WHERE s.id = ANY(l.assignment_ids)), 0)::int AS clicks,
        coalesce((SELECT count(*) FROM ab_conversions c JOIN orders o ON o.id = c.order_id AND o.status = 'paid' WHERE c.assignment_id = s.id), 0)::int AS orders,
        coalesce((SELECT sum(coalesce(o.amount, 0)) FROM ab_conversions c JOIN orders o ON o.id = c.order_id AND o.status = 'paid' WHERE c.assignment_id = s.id), 0)::float AS revenue
      FROM ab_assignments s WHERE s.test_id = ${testId}
    )
    SELECT variant_id,
      count(*)::int AS assigned,
      count(*) FILTER (WHERE reached)::int AS reached,
      count(*) FILTER (WHERE reached AND clicks > 0)::int AS clicked,
      coalesce(sum(clicks) FILTER (WHERE reached), 0)::int AS clicks,
      count(*) FILTER (WHERE reached AND replied)::int AS replied,
      count(*) FILTER (WHERE reached AND orders > 0)::int AS buyers,
      coalesce(sum(orders) FILTER (WHERE reached), 0)::int AS orders,
      coalesce(sum(revenue) FILTER (WHERE reached), 0)::float AS revenue,
      coalesce(sum(revenue * revenue) FILTER (WHERE reached), 0)::float AS revenue_sq
    FROM per GROUP BY variant_id`;
  const [cur] = await sql<{ currencies: string[] }[]>`
    SELECT coalesce(array_agg(DISTINCT o.currency) FILTER (WHERE o.currency IS NOT NULL), '{}') AS currencies
    FROM ab_conversions c JOIN ab_assignments s ON s.id = c.assignment_id JOIN orders o ON o.id = c.order_id
    WHERE s.test_id = ${testId} AND o.status = 'paid'`;
  const goal = t.goal;
  const out: (VariantResult & { _sq: number })[] = variants.map((v) => {
    const r = rows.find((x) => x.variant_id === v.id) ?? {};
    const reached = r.reached ?? 0;
    const div = (x: number) => (reached ? x / reached : 0);
    return {
      id: v.id,
      key: v.key,
      name: v.name,
      weight: v.weight,
      assigned: r.assigned ?? 0,
      reached,
      clicked: r.clicked ?? 0,
      clicks: r.clicks ?? 0,
      replied: r.replied ?? 0,
      buyers: r.buyers ?? 0,
      orders: r.orders ?? 0,
      revenue: Math.round((r.revenue ?? 0) * 100) / 100,
      click_rate: div(r.clicked ?? 0),
      reply_rate: div(r.replied ?? 0),
      sale_rate: div(r.buyers ?? 0),
      revenue_per_person: div(r.revenue ?? 0),
      leader_beats_this: null,
      is_leader: false,
      _sq: r.revenue_sq ?? 0,
    };
  });

  // Versions that still get new people (share above 0), plus any that already reached people
  const contenders = out.filter((r) => r.weight > 0 || r.reached > 0);
  const verdict: Verdict = { state: 'no_data', leader_variant_id: null, leader_key: null, confidence: null, needed: 0, summary: '' };
  const totalReached = out.reduce((s, r) => s + r.reached, 0);
  const sorted = [...contenders].sort((a, b) => metricOf(b, goal) - metricOf(a, goal));
  const leader = sorted[0];
  const tie = !leader || sorted.length < 2 || metricOf(leader, goal) === metricOf(sorted[1]!, goal);
  if (leader && !tie) {
    leader.is_leader = true;
    verdict.leader_variant_id = leader.id;
    verdict.leader_key = leader.key;
    let minConf = 1;
    for (const r of contenders) {
      if (r === leader) continue;
      let c: number;
      if (goal === 'revenue') {
        const varOf = (x: typeof r) => {
          if (x.reached < 2) return 0;
          const mean = x.revenue_per_person;
          return Math.max(0, (x._sq - x.reached * mean * mean) / (x.reached - 1));
        };
        c = meanConfidence(leader.revenue_per_person, varOf(leader), leader.reached, r.revenue_per_person, varOf(r), r.reached);
      } else {
        const x = (v: VariantResult) => (goal === 'clicks' ? v.clicked : goal === 'replies' ? v.replied : v.buyers);
        c = rateConfidence(x(leader), leader.reached, x(r), r.reached);
      }
      r.leader_beats_this = Math.round(c * 1000) / 1000;
      minConf = Math.min(minConf, c);
    }
    verdict.confidence = Math.round(minConf * 1000) / 1000;
  }
  const needed = Math.max(0, ...contenders.map((r) => t.min_sends - r.reached));
  verdict.needed = needed;
  const label = (r: VariantResult) => `${r.key}${r.name ? ` (${r.name})` : ''}`;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const winnerKey = t.winner_variant_id ? out.find((r) => r.id === t.winner_variant_id) : null;
  if (t.status === 'completed') {
    verdict.state = 'ended';
    verdict.summary = winnerKey ? `Ended. Version ${label(winnerKey)} now goes to everyone.` : `Ended without changing anything.`;
  } else if (totalReached === 0) {
    verdict.state = 'no_data';
    verdict.summary = `Waiting for the first people. Each version needs to reach ${t.min_sends} people.`;
  } else if (needed > 0) {
    verdict.state = 'collecting';
    verdict.summary = leader && !tie
      ? `${label(leader)} is ahead so far (${pct(verdict.confidence ?? 0)} sure). Each version needs ${t.min_sends} people; the smallest still needs ${needed} more.`
      : `Collecting results. Each version needs ${t.min_sends} people; the smallest still needs ${needed} more.`;
  } else if (leader && !tie && (verdict.confidence ?? 0) >= Number(t.confidence)) {
    verdict.state = 'winner';
    verdict.summary = `${label(leader)} wins on ${GOAL_LABELS[goal]}, ${pct(verdict.confidence!)} sure.`;
  } else {
    verdict.state = 'too_close';
    verdict.summary = leader && !tie
      ? `${label(leader)} is ahead, but only ${pct(verdict.confidence ?? 0)} sure. The test keeps going until it is ${pct(Number(t.confidence))} sure.`
      : `The versions are level so far. The test keeps going.`;
  }
  return {
    goal,
    currency: cur?.currencies?.length === 1 ? cur.currencies[0] : cur?.currencies?.length ? 'mixed' : null,
    reply_window_hours: REPLY_WINDOW_HOURS,
    sale_window_days: SALE_WINDOW_DAYS,
    variants: out.map(({ _sq, ...r }) => r),
    verdict,
  };
}

/** Look at running tests: note the first time a version wins, and apply it when the test is set to switch automatically. */
export async function evaluateTests() {
  const tests = await sql<TestRow[]>`SELECT * FROM ab_tests WHERE status = 'running'`;
  for (const t of tests) {
    try {
      const r = await results(t.id, t);
      if (r.verdict.state !== 'winner' || !r.verdict.leader_variant_id) continue;
      const leader = r.variants.find((v) => v.id === r.verdict.leader_variant_id)!;
      if (!t.winner_found_at) {
        await sql`UPDATE ab_tests SET winner_found_at = now(), updated_at = now() WHERE id = ${t.id}`;
        await emit({
          type: 'ab_test.winner_found',
          workspaceId: t.workspace_id,
          automationId: t.automation_id,
          flowId: t.flow_id,
          data: { test_id: t.id, name: t.name, winner: { id: leader.id, key: leader.key, name: leader.name }, confidence: r.verdict.confidence, goal: t.goal, auto_apply: t.auto_apply },
        });
      }
      if (t.auto_apply) {
        // run in the test's workspace so the usual checks apply
        const { runWithContext } = await import('../context.js');
        await runWithContext({ workspaceId: t.workspace_id, agency: false, role: 'system' }, () =>
          endTest(t.id, { variantId: leader.id, reason: `Version ${leader.key} won on ${GOAL_LABELS[t.goal]} (${Math.round((r.verdict.confidence ?? 0) * 100)}% sure) and was applied automatically` }),
        );
      }
    } catch (err: any) {
      logger.warn({ err: err.message, test: t.id }, 'A/B test check failed');
    }
  }
}

registerJob('abtests.tick', async () => {
  try {
    await evaluateTests();
  } finally {
    await enqueue('abtests.tick', {}, { delayMs: 10 * 60_000, dedupeKey: 'abtests.tick' });
  }
});
