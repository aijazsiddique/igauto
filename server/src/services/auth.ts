import { sql } from '../db.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { inWs, requireWs } from '../context.js';

export interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  workspace_id: string | null;
  password_hash: string;
  created_at: Date;
}

export const SESSION_DAYS = 30;

export function publicUser(u: UserRow) {
  return { id: u.id, email: u.email, name: u.name, role: u.role, workspace_id: u.workspace_id ?? null, created_at: u.created_at };
}

export async function userCount() {
  const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM users`;
  return r!.n;
}

function checkPassword(pw: string) {
  if (typeof pw !== 'string' || pw.length < 10) throw new HttpError(400, 'Password must be at least 10 characters');
  if (pw.length > 200) throw new HttpError(400, 'Password too long');
}

function checkEmail(email: string) {
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Valid email required');
}

export async function createUser(email: string, password: string, name = '', role = 'owner', workspaceId: string | null = null) {
  checkEmail(email);
  checkPassword(password);
  if (workspaceId && role !== 'client') throw new HttpError(400, 'Workspace users have the client role');
  if (!workspaceId && role === 'client') throw new HttpError(400, 'Client users need a workspace');
  const hash = await hashPassword(password);
  try {
    const [u] = await sql<UserRow[]>`
      INSERT INTO users (email, name, password_hash, role, workspace_id)
      VALUES (${email.toLowerCase().trim()}, ${name.slice(0, 120)}, ${hash}, ${role}, ${workspaceId}) RETURNING *`;
    return u!;
  } catch (e: any) {
    if (e?.code === '23505') throw new HttpError(409, 'A user with that email already exists');
    throw e;
  }
}

/** First-run setup: only allowed when no user exists. Uses an advisory lock to avoid races. */
export async function setupOwner(email: string, password: string, name: string) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(777001)`;
    const [r] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM users`;
    if (r!.n > 0) throw new HttpError(409, 'Setup already completed');
    checkEmail(email);
    checkPassword(password);
    const hash = await hashPassword(password);
    const [u] = await tx<UserRow[]>`
      INSERT INTO users (email, name, password_hash, role) VALUES (${email.toLowerCase().trim()}, ${name ?? ''}, ${hash}, 'owner') RETURNING *`;
    return u!;
  });
}

export async function authenticate(email: string, password: string): Promise<UserRow | null> {
  const [u] = await sql<UserRow[]>`SELECT * FROM users WHERE email = ${String(email ?? '').toLowerCase().trim()}`;
  if (!u) {
    // constant-ish time: still run a hash
    await verifyPassword(String(password ?? ''), 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==');
    return null;
  }
  return (await verifyPassword(String(password ?? ''), u.password_hash)) ? u : null;
}

export async function createSession(userId: string, ip?: string, ua?: string) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await sql`INSERT INTO sessions (id, user_id, expires_at, ip, user_agent) VALUES (${sha256(token)}, ${userId}, ${expires}, ${ip ?? null}, ${(ua ?? '').slice(0, 300)})`;
  return { token, expires };
}

export async function sessionUser(token: string | undefined): Promise<UserRow | null> {
  if (!token) return null;
  const rows = await sql<UserRow[]>`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ${sha256(token)} AND s.expires_at > now()`;
  return rows[0] ?? null;
}

export async function destroySession(token: string | undefined) {
  if (token) await sql`DELETE FROM sessions WHERE id = ${sha256(token)}`;
}

export async function changePassword(userId: string, current: string, next: string) {
  const [u] = await sql<UserRow[]>`SELECT * FROM users WHERE id = ${userId}`;
  if (!u || !(await verifyPassword(current, u.password_hash))) throw new HttpError(400, 'Current password is wrong');
  checkPassword(next);
  await sql`UPDATE users SET password_hash = ${await hashPassword(next)} WHERE id = ${userId}`;
  await sql`DELETE FROM sessions WHERE user_id = ${userId}`;
}

// ---- API keys ----

export async function createApiKey(name: string, userId?: string) {
  const key = `iga_${randomToken(32)}`;
  const [row] = await sql`
    INSERT INTO api_keys (workspace_id, name, key_hash, prefix, created_by)
    VALUES (${requireWs()}, ${name.slice(0, 80) || 'API key'}, ${sha256(key)}, ${key.slice(0, 12)}, ${userId ?? null})
    RETURNING id, name, prefix, created_at`;
  return { ...row, key };
}

export async function listApiKeys() {
  return sql`SELECT id, name, prefix, last_used_at, revoked_at, created_at FROM api_keys WHERE ${inWs('workspace_id')} ORDER BY created_at DESC`;
}

export async function revokeApiKey(id: string) {
  await sql`UPDATE api_keys SET revoked_at = now() WHERE id = ${id} AND ${inWs('workspace_id')}`;
}

export async function verifyApiKey(key: string | undefined): Promise<{ id: string; name: string; workspace_id: string } | null> {
  if (!key || !key.startsWith('iga_')) return null;
  const rows = await sql<{ id: string; name: string; workspace_id: string }[]>`
    UPDATE api_keys SET last_used_at = now() WHERE key_hash = ${sha256(key)} AND revoked_at IS NULL RETURNING id, name, workspace_id`;
  return rows[0] ?? null;
}

export async function cleanupSessions() {
  await sql`DELETE FROM sessions WHERE expires_at < now()`;
  await sql`DELETE FROM oauth_states WHERE created_at < now() - interval '1 hour'`;
}
