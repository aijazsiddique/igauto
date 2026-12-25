import { z } from 'zod';
import { sql } from '../db.js';
import { HttpError } from '../util/errors.js';
import { createUser, publicUser } from './auth.js';

/** Client workspaces: each client gets its own accounts, automations, contacts, AI, products and logins. */

export interface WorkspaceRow {
  id: string;
  name: string;
  is_main: boolean;
  allow_apify: boolean;
  notes: string;
  created_at: Date;
}

const input = z.object({
  name: z.string().trim().min(1).max(80),
  allow_apify: z.boolean().optional(),
  notes: z.string().max(2000).optional(),
});

export async function listWorkspaces(onlyId?: string | null) {
  return sql`
    SELECT w.id, w.name, w.is_main, w.allow_apify, w.notes, w.created_at,
      (SELECT count(*)::int FROM ig_accounts a WHERE a.workspace_id = w.id) AS accounts,
      (SELECT count(*)::int FROM users u WHERE u.workspace_id = w.id) AS users,
      (SELECT count(*)::int FROM contacts c JOIN ig_accounts a ON a.id = c.account_id WHERE a.workspace_id = w.id) AS contacts
    FROM workspaces w
    WHERE (${onlyId ?? null}::uuid IS NULL OR w.id = ${onlyId ?? null}::uuid)
    ORDER BY w.is_main DESC, lower(w.name)`;
}

export async function getWorkspace(id: string): Promise<WorkspaceRow> {
  const [w] = await sql<WorkspaceRow[]>`SELECT id, name, is_main, allow_apify, notes, created_at FROM workspaces WHERE id = ${id}`;
  if (!w) throw new HttpError(404, 'Workspace not found');
  return w;
}

export async function createWorkspace(raw: unknown) {
  const i = input.parse(raw);
  const [w] = await sql<WorkspaceRow[]>`
    INSERT INTO workspaces (name, allow_apify, notes) VALUES (${i.name}, ${i.allow_apify ?? false}, ${i.notes ?? ''})
    RETURNING id, name, is_main, allow_apify, notes, created_at`;
  return w!;
}

export async function updateWorkspace(id: string, raw: unknown) {
  const cur = await getWorkspace(id);
  const i = input.partial().parse(raw);
  const [w] = await sql<WorkspaceRow[]>`
    UPDATE workspaces SET name = ${i.name ?? cur.name}, allow_apify = ${i.allow_apify ?? cur.allow_apify}, notes = ${i.notes ?? cur.notes}, updated_at = now()
    WHERE id = ${id} RETURNING id, name, is_main, allow_apify, notes, created_at`;
  return w!;
}

/** Deletes the workspace and everything in it (accounts, contacts, flows, client logins...). The main workspace stays. */
export async function deleteWorkspace(id: string, confirmName: string) {
  const w = await getWorkspace(id);
  if (w.is_main) throw new HttpError(400, 'The main workspace cannot be deleted');
  if (String(confirmName ?? '').trim() !== w.name) throw new HttpError(400, `Type the workspace name "${w.name}" to confirm`);
  await sql`DELETE FROM workspaces WHERE id = ${id}`;
  return { ok: true };
}

export async function listWorkspaceUsers(id: string) {
  await getWorkspace(id);
  const rows = await sql`SELECT * FROM users WHERE workspace_id = ${id} ORDER BY created_at`;
  return rows.map((u: any) => publicUser(u));
}

export async function addWorkspaceUser(id: string, raw: { email?: string; password?: string; name?: string }) {
  const w = await getWorkspace(id);
  if (w.is_main) throw new HttpError(400, 'Add people to the main workspace under Settings > Team');
  const u = await createUser(String(raw.email ?? ''), String(raw.password ?? ''), String(raw.name ?? ''), 'client', id);
  return publicUser(u);
}
