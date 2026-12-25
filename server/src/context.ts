import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from './db.js';
import { HttpError } from './util/errors.js';

/**
 * Request context. Every API and MCP request runs inside one workspace; services filter by it.
 * Background jobs and Meta webhooks run without a context and act on rows by id (the row knows its workspace).
 */
export interface RequestContext {
  workspaceId: string;
  userId?: string;
  role?: string;
  /** Agency users (owner / member, no fixed workspace) can open every workspace. Client users cannot. */
  agency: boolean;
  apiKeyId?: string;
}

const als = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return als.run(ctx, fn);
}

export function currentContext(): RequestContext | undefined {
  return als.getStore();
}

/** Workspace of the current request, or null in background work (no filtering). */
export function wsId(): string | null {
  return als.getStore()?.workspaceId ?? null;
}

/** Workspace of the current request; throws when called outside a request. */
export function requireWs(): string {
  const w = als.getStore()?.workspaceId;
  if (!w) throw new HttpError(500, 'No workspace in context');
  return w;
}

let mainCache: string | null = null;
export async function mainWorkspaceId(): Promise<string> {
  if (mainCache) return mainCache;
  const [r] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE is_main LIMIT 1`;
  if (!r) throw new Error('Main workspace missing (run migrations)');
  mainCache = r.id;
  return r.id;
}

export function resetContextCache() {
  mainCache = null;
}

/** Workspace that owns an Instagram account (for background work). */
export async function workspaceOfAccount(accountId: string): Promise<string> {
  const [r] = await sql<{ workspace_id: string }[]>`SELECT workspace_id FROM ig_accounts WHERE id = ${accountId}`;
  if (!r) throw new HttpError(404, 'Account not found');
  return r.workspace_id;
}

/** SQL condition "column belongs to the current workspace" (always true in background work). */
export function inWs(column: string) {
  const ws = wsId();
  return sql`(${ws}::uuid IS NULL OR ${sql(column)} = ${ws}::uuid)`;
}

/** SQL condition "account id belongs to the current workspace" for tables that only have account_id. */
export function accountInWs(column: string) {
  const ws = wsId();
  return sql`(${ws}::uuid IS NULL OR ${sql(column)} IN (SELECT id FROM ig_accounts WHERE workspace_id = ${ws}::uuid))`;
}
