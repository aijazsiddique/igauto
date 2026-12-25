import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { emit } from './events.js';
import { IgAccountRow, clientFor } from './accounts.js';
import { logger } from '../logger.js';
import { accountInWs, workspaceOfAccount } from '../context.js';

export interface ContactRow {
  id: string;
  account_id: string;
  igsid: string;
  username: string | null;
  name: string | null;
  profile_pic: string | null;
  follower_count: number | null;
  is_follower: boolean | null;
  is_following: boolean | null;
  subscribed: boolean;
  automation_paused_until: Date | null;
  last_inbound_at: Date | null;
  last_outbound_at: Date | null;
  last_interaction_at: Date | null;
  first_source: string | null;
  custom_fields: Record<string, unknown>;
  notes: string;
  unread_count: number;
  last_message_preview: string | null;
  profile_fetched_at: Date | null;
  created_at: Date;
}

export const WINDOW_MS = 24 * 3600_000;
export const HUMAN_AGENT_MS = 7 * 24 * 3600_000;

export function inWindow(c: Pick<ContactRow, 'last_inbound_at'>, now = Date.now()): boolean {
  return !!c.last_inbound_at && now - new Date(c.last_inbound_at).getTime() < WINDOW_MS;
}

export function inHumanAgentWindow(c: Pick<ContactRow, 'last_inbound_at'>, now = Date.now()): boolean {
  return !!c.last_inbound_at && now - new Date(c.last_inbound_at).getTime() < HUMAN_AGENT_MS;
}

/** Get or create contact. Returns { contact, created }. */
export async function upsertContact(
  accountId: string,
  igsid: string,
  info: { username?: string | null; source?: string } = {},
): Promise<{ contact: ContactRow; created: boolean }> {
  const existing = await sql<ContactRow[]>`SELECT * FROM contacts WHERE account_id = ${accountId} AND igsid = ${igsid}`;
  if (existing[0]) {
    if (info.username && !existing[0].username) {
      await sql`UPDATE contacts SET username = ${info.username} WHERE id = ${existing[0].id}`;
      existing[0].username = info.username;
    }
    return { contact: existing[0], created: false };
  }
  const rows = await sql<(ContactRow & { inserted: boolean })[]>`
    INSERT INTO contacts (account_id, igsid, username, first_source)
    VALUES (${accountId}, ${igsid}, ${info.username ?? null}, ${info.source ?? null})
    ON CONFLICT (account_id, igsid) DO UPDATE SET updated_at = contacts.updated_at
    RETURNING *, (xmax = 0) AS inserted`;
  const row = rows[0]!;
  const created = row.inserted;
  delete (row as any).inserted;
  if (created) await emit({ type: 'contact.created', accountId, contactId: row.id, data: { igsid, username: info.username ?? null, source: info.source } });
  return { contact: row, created };
}

export async function getContact(id: string): Promise<ContactRow> {
  const rows = await sql<ContactRow[]>`SELECT * FROM contacts WHERE id = ${id} AND ${accountInWs('account_id')}`;
  if (!rows[0]) throw new HttpError(404, 'Contact not found');
  return rows[0];
}

/** Fetch name/username/follow status via User Profile API (only works once user has messaged / consented). */
export async function refreshProfile(account: IgAccountRow, contact: ContactRow, force = false): Promise<ContactRow> {
  if (!force && contact.profile_fetched_at && Date.now() - new Date(contact.profile_fetched_at).getTime() < 6 * 3600_000) {
    return contact;
  }
  try {
    const p = await clientFor(account).userProfile(contact.igsid);
    const rows = await sql<ContactRow[]>`
      UPDATE contacts SET
        username = COALESCE(${p.username ?? null}, username),
        name = COALESCE(${p.name ?? null}, name),
        profile_pic = COALESCE(${p.profile_pic ?? null}, profile_pic),
        follower_count = COALESCE(${p.follower_count ?? null}, follower_count),
        is_follower = COALESCE(${p.is_user_follow_business ?? null}, is_follower),
        is_following = COALESCE(${p.is_business_follow_user ?? null}, is_following),
        profile_fetched_at = now(), updated_at = now()
      WHERE id = ${contact.id} RETURNING *`;
    return rows[0]!;
  } catch (err: any) {
    logger.debug({ err: err.message, contact: contact.id }, 'profile fetch failed');
    await sql`UPDATE contacts SET profile_fetched_at = now() WHERE id = ${contact.id}`;
    return contact;
  }
}

export async function contactTags(contactId: string): Promise<{ id: string; name: string; color: string }[]> {
  return sql`SELECT t.id, t.name, t.color FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = ${contactId} ORDER BY t.name`;
}

export async function ensureTag(name: string, workspaceId: string): Promise<string> {
  const clean = name.trim().slice(0, 64);
  if (!clean) throw new HttpError(400, 'Tag name required');
  const rows = await sql<{ id: string }[]>`
    INSERT INTO tags (workspace_id, name) VALUES (${workspaceId}, ${clean})
    ON CONFLICT (workspace_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`;
  return rows[0]!.id;
}

export async function addTag(contact: Pick<ContactRow, 'id' | 'account_id'>, tagName: string) {
  const tagId = await ensureTag(tagName, await workspaceOfAccount(contact.account_id));
  const r = await sql`INSERT INTO contact_tags (contact_id, tag_id) VALUES (${contact.id}, ${tagId}) ON CONFLICT DO NOTHING RETURNING 1`;
  if (r.length) await emit({ type: 'contact.tag_added', accountId: contact.account_id, contactId: contact.id, data: { tag: tagName } });
}

export async function removeTag(contact: Pick<ContactRow, 'id' | 'account_id'>, tagName: string) {
  const r = await sql`
    DELETE FROM contact_tags WHERE contact_id = ${contact.id}
      AND tag_id IN (SELECT id FROM tags WHERE name = ${tagName.trim()}
        AND workspace_id = (SELECT workspace_id FROM ig_accounts WHERE id = ${contact.account_id})) RETURNING 1`;
  if (r.length) await emit({ type: 'contact.tag_removed', accountId: contact.account_id, contactId: contact.id, data: { tag: tagName } });
}

export async function setField(contact: Pick<ContactRow, 'id' | 'account_id'>, key: string, value: unknown) {
  const k = key.trim();
  if (!/^[a-zA-Z0-9_]{1,64}$/.test(k)) throw new HttpError(400, `Invalid field key "${key}"`);
  if (value === null || value === undefined || value === '') {
    await sql`UPDATE contacts SET custom_fields = custom_fields - ${k}, updated_at = now() WHERE id = ${contact.id}`;
  } else {
    await sql`UPDATE contacts SET custom_fields = custom_fields || ${sql.json({ [k]: value } as any)}, updated_at = now() WHERE id = ${contact.id}`;
  }
  await emit({ type: 'contact.field_set', accountId: contact.account_id, contactId: contact.id, data: { key: k, value } });
}

export interface ContactFilter {
  accountId?: string;
  search?: string;
  tag?: string;
  inWindowOnly?: boolean;
  limit?: number;
  offset?: number;
  sort?: 'recent' | 'created';
}

export async function listContacts(f: ContactFilter) {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);
  const search = f.search ? `%${f.search.toLowerCase()}%` : null;
  const where = sql`
    WHERE (${f.accountId ?? null}::uuid IS NULL OR c.account_id = ${f.accountId ?? null}::uuid)
      AND ${accountInWs('c.account_id')}
      AND (${search}::text IS NULL OR lower(coalesce(c.username,'')) LIKE ${search} OR lower(coalesce(c.name,'')) LIKE ${search})
      AND (${f.tag ?? null}::text IS NULL OR EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id AND t.name = ${f.tag ?? null}))
      AND (${!!f.inWindowOnly} = false OR c.last_inbound_at > now() - interval '24 hours')`;
  const order = f.sort === 'created' ? sql`c.created_at DESC` : sql`c.last_interaction_at DESC NULLS LAST, c.created_at DESC`;
  const rows = await sql`
    SELECT c.*, a.username AS account_username,
      COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) ORDER BY t.name)
        FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id), '[]'::json) AS tags
    FROM contacts c JOIN ig_accounts a ON a.id = c.account_id
    ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`;
  const [{ count }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM contacts c ${where}`;
  return { items: rows, total: count };
}

export async function contactDetail(id: string) {
  const c = await getContact(id);
  const tags = await contactTags(id);
  const runs = await sql`
    SELECT r.id, r.status, r.current_node_id, r.created_at, r.updated_at, f.name AS flow_name
    FROM flow_runs r JOIN flows f ON f.id = r.flow_id WHERE r.contact_id = ${id} ORDER BY r.created_at DESC LIMIT 10`;
  return { ...c, tags, in_window: inWindow(c), recent_runs: runs };
}

export async function updateContact(
  id: string,
  patch: {
    notes?: string;
    subscribed?: boolean;
    pause_automation_minutes?: number | null;
    add_tags?: string[];
    remove_tags?: string[];
    fields?: Record<string, unknown>;
  },
) {
  const c = await getContact(id);
  if (patch.notes !== undefined) await sql`UPDATE contacts SET notes = ${patch.notes}, updated_at = now() WHERE id = ${id}`;
  if (patch.subscribed !== undefined) await sql`UPDATE contacts SET subscribed = ${patch.subscribed}, updated_at = now() WHERE id = ${id}`;
  if (patch.pause_automation_minutes !== undefined) {
    const until = patch.pause_automation_minutes ? new Date(Date.now() + patch.pause_automation_minutes * 60_000) : null;
    await sql`UPDATE contacts SET automation_paused_until = ${until}, updated_at = now() WHERE id = ${id}`;
  }
  for (const t of patch.add_tags ?? []) await addTag(c, t);
  for (const t of patch.remove_tags ?? []) await removeTag(c, t);
  for (const [k, v] of Object.entries(patch.fields ?? {})) await setField(c, k, v);
  return contactDetail(id);
}

export async function deleteContact(id: string) {
  await getContact(id);
  await sql`DELETE FROM contacts WHERE id = ${id}`;
}
