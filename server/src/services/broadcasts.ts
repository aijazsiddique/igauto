import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { accountInWs } from '../context.js';
import { config } from '../config.js';
import { enqueue, registerJob } from '../jobs.js';
import { getAccount } from './accounts.js';
import { getContact, inWindow } from './contacts.js';
import { MessageData, sendMessageData } from './messaging.js';
import { getFlow, messageDataSchema, startFlow } from './flows.js';

export const segmentSchema = z
  .object({
    tags_any: z.array(z.string()).max(50).optional(),
    tags_all: z.array(z.string()).max(50).optional(),
    exclude_tags: z.array(z.string()).max(50).optional(),
    field_equals: z.record(z.string(), z.string()).optional(),
    is_follower: z.boolean().optional(),
  })
  .strict();

export const broadcastInputSchema = z.object({
  account_id: z.string().uuid(),
  name: z.string().min(1).max(120),
  flow_id: z.string().uuid().nullable().optional(),
  message: messageDataSchema.nullable().optional(),
  segment: segmentSchema.default({}),
  scheduled_at: z.string().datetime({ offset: true }).nullable().optional(),
});

type Segment = z.infer<typeof segmentSchema>;

/** Contacts matching the segment who are reachable right now (subscribed and inside the 24h window). */
function segmentQuery(accountId: string, seg: Segment) {
  const tagsAny = seg.tags_any?.length ? seg.tags_any : null;
  const tagsAll = seg.tags_all?.length ? seg.tags_all : null;
  const excl = seg.exclude_tags?.length ? seg.exclude_tags : null;
  const fields = seg.field_equals && Object.keys(seg.field_equals).length ? seg.field_equals : null;
  return sql`
    FROM contacts c
    WHERE c.account_id = ${accountId}
      AND c.subscribed
      AND (${tagsAny}::text[] IS NULL OR EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id AND t.name = ANY(${tagsAny}::text[])))
      AND (${tagsAll}::text[] IS NULL OR (SELECT count(DISTINCT t.name) FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id AND t.name = ANY(${tagsAll}::text[])) = cardinality(${tagsAll}::text[]))
      AND (${excl}::text[] IS NULL OR NOT EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id AND t.name = ANY(${excl}::text[])))
      AND (${fields ? sql.json(fields) : null}::jsonb IS NULL OR c.custom_fields @> ${fields ? sql.json(fields) : null}::jsonb)
      AND (${seg.is_follower ?? null}::boolean IS NULL OR c.is_follower = ${seg.is_follower ?? null}::boolean)`;
}

export async function previewSegment(accountId: string, seg: Segment) {
  const [r] = await sql<{ total: number; reachable: number }[]>`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE c.last_inbound_at > now() - interval '24 hours')::int AS reachable
    ${segmentQuery(accountId, seg)}`;
  return r!;
}

export async function listBroadcasts(accountId?: string) {
  return sql`
    SELECT b.*, a.username AS account_username, f.name AS flow_name
    FROM broadcasts b JOIN ig_accounts a ON a.id = b.account_id LEFT JOIN flows f ON f.id = b.flow_id
    WHERE (${accountId ?? null}::uuid IS NULL OR b.account_id = ${accountId ?? null}::uuid)
      AND ${accountInWs('b.account_id')}
    ORDER BY b.created_at DESC LIMIT 200`;
}

export async function getBroadcast(id: string) {
  const [b] = await sql`SELECT * FROM broadcasts WHERE id = ${id} AND ${accountInWs('account_id')}`;
  if (!b) throw new HttpError(404, 'Broadcast not found');
  return b;
}

export async function createBroadcast(raw: unknown, sendNow = false) {
  const p = broadcastInputSchema.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid broadcast', p.error.issues.slice(0, 10));
  const i = p.data;
  if (!i.flow_id && !i.message) throw new HttpError(400, 'Choose a flow or write a message');
  await getAccount(i.account_id);
  if (i.flow_id) await getFlow(i.flow_id);
  const status = sendNow ? 'sending' : i.scheduled_at ? 'scheduled' : 'draft';
  const [b] = await sql`
    INSERT INTO broadcasts (account_id, name, flow_id, message, segment, status, scheduled_at)
    VALUES (${i.account_id}, ${i.name}, ${i.flow_id ?? null}, ${i.message ? sql.json(i.message as any) : null},
      ${sql.json(i.segment as any)}, ${status}, ${i.scheduled_at ? new Date(i.scheduled_at) : null})
    RETURNING *`;
  if (sendNow) await enqueue('broadcast.start', { broadcastId: b!.id });
  else if (i.scheduled_at) await enqueue('broadcast.start', { broadcastId: b!.id }, { runAt: new Date(i.scheduled_at) });
  return b!;
}

export async function sendBroadcast(id: string) {
  const b = await getBroadcast(id);
  if (!['draft', 'scheduled', 'failed'].includes(b.status)) throw new HttpError(409, `Broadcast is ${b.status}`);
  await sql`UPDATE broadcasts SET status = 'sending', updated_at = now() WHERE id = ${id}`;
  await enqueue('broadcast.start', { broadcastId: id });
  return getBroadcast(id);
}

export async function cancelBroadcast(id: string) {
  await getBroadcast(id);
  await sql`UPDATE broadcasts SET status = 'cancelled', updated_at = now() WHERE id = ${id} AND status IN ('draft','scheduled','sending')`;
  return getBroadcast(id);
}

export async function deleteBroadcast(id: string) {
  await getBroadcast(id);
  await sql`DELETE FROM broadcasts WHERE id = ${id}`;
}

registerJob('broadcast.start', async ({ broadcastId }) => {
  const [b] = await sql`SELECT * FROM broadcasts WHERE id = ${broadcastId}`;
  if (!b || !['scheduled', 'sending', 'draft'].includes(b.status)) return;
  const contacts = await sql<{ id: string; last_inbound_at: Date | null }[]>`SELECT c.id, c.last_inbound_at ${segmentQuery(b.account_id, b.segment)}`;
  const reachable = contacts.filter((c) => inWindow(c));
  const skipped = contacts.length - reachable.length;
  await sql`
    UPDATE broadcasts SET status = 'sending', started_at = now(), total_count = ${contacts.length},
      skipped_count = ${skipped}, sent_count = 0, failed_count = 0, updated_at = now()
    WHERE id = ${broadcastId}`;
  if (!reachable.length) {
    await sql`UPDATE broadcasts SET status = 'sent', finished_at = now() WHERE id = ${broadcastId}`;
    return;
  }
  const gap = Math.max(50, Math.round(1000 / Math.max(config.broadcastRatePerSec, 0.1)));
  let i = 0;
  for (const c of reachable) {
    await enqueue('broadcast.send', { broadcastId, contactId: c.id }, { delayMs: i * gap, maxAttempts: 2 });
    i++;
  }
});

registerJob('broadcast.send', async ({ broadcastId, contactId }) => {
  const [b] = await sql`SELECT * FROM broadcasts WHERE id = ${broadcastId}`;
  if (!b || b.status !== 'sending') return;
  let ok = false;
  try {
    const contact = await getContact(contactId);
    const account = await getAccount(b.account_id);
    if (!inWindow(contact)) {
      await sql`UPDATE broadcasts SET skipped_count = skipped_count + 1 WHERE id = ${broadcastId}`;
    } else {
      if (b.flow_id) await startFlow(b.flow_id, account, contact, { trigger: 'broadcast' });
      else await sendMessageData(account, contact, b.message as MessageData, { source: 'broadcast' });
      ok = true;
      await sql`UPDATE broadcasts SET sent_count = sent_count + 1 WHERE id = ${broadcastId}`;
    }
  } catch {
    await sql`UPDATE broadcasts SET failed_count = failed_count + 1 WHERE id = ${broadcastId}`;
  }
  void ok;
  await sql`
    UPDATE broadcasts SET status = 'sent', finished_at = now(), updated_at = now()
    WHERE id = ${broadcastId} AND status = 'sending'
      AND sent_count + failed_count + skipped_count >= total_count`;
});
