import { sql } from '../db.js';
import { hmacSha256Hex } from '../crypto.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { assertPublicUrl } from '../util/net.js';
import { mainWorkspaceId, wsId } from '../context.js';

export const OUTGOING_EVENT_TYPES = [
  'message.received',
  'message.sent',
  'comment.received',
  'contact.created',
  'contact.tag_added',
  'contact.tag_removed',
  'contact.field_set',
  'automation.triggered',
  'flow.notify',
  'flow.completed',
  'post.published',
  'post.failed',
  'post.first_comment_posted',
  'post.first_comment_failed',
  'account.connected',
  'account.token_error',
  'ai.replied',
  'ai.handoff',
  'ai.failed',
  'order.created',
  'order.paid',
  'giveaway.drawn',
  'ab_test.winner_found',
  'ab_test.completed',
  'pin.published',
  'pin.failed',
  'pinterest.token_error',
  'pinterest.trends_captured',
  'tiktok.post_published',
  'tiktok.post_failed',
  'tiktok.first_comment_posted',
  'tiktok.comment',
  'tiktok.comment_replied',
  'tiktok.token_error',
  'youtube.video_uploaded',
  'youtube.post_published',
  'youtube.post_failed',
  'youtube.first_comment_posted',
  'youtube.comment',
  'youtube.comment_replied',
  'youtube.token_error',
] as const;

export interface EventInput {
  type: string;
  accountId?: string | null;
  contactId?: string | null;
  automationId?: string | null;
  flowId?: string | null;
  /** used for events that have no account */
  workspaceId?: string | null;
  data?: Record<string, unknown>;
}

/** Record an analytics event and fan out to subscribed outgoing webhooks */
export async function emit(ev: EventInput): Promise<void> {
  try {
    await sql`
      INSERT INTO events (account_id, contact_id, automation_id, flow_id, type, data)
      VALUES (${ev.accountId ?? null}, ${ev.contactId ?? null}, ${ev.automationId ?? null}, ${ev.flowId ?? null}, ${ev.type}, ${sql.json((ev.data ?? {}) as any)})`;
    // Webhooks of the workspace that owns the account (or of the current request's workspace)
    const ws = ev.accountId
      ? (await sql<{ workspace_id: string }[]>`SELECT workspace_id FROM ig_accounts WHERE id = ${ev.accountId}`)[0]?.workspace_id
      : (ev.workspaceId ?? wsId() ?? (await mainWorkspaceId()));
    if (!ws) return;
    const hooks = await sql<{ id: string }[]>`
      SELECT id FROM outgoing_webhooks WHERE active AND workspace_id = ${ws} AND (${ev.type} = ANY(events) OR '*' = ANY(events))`;
    for (const h of hooks) {
      await enqueue('webhook.deliver', {
        hookId: h.id,
        event: {
          type: ev.type,
          account_id: ev.accountId ?? null,
          contact_id: ev.contactId ?? null,
          automation_id: ev.automationId ?? null,
          flow_id: ev.flowId ?? null,
          data: ev.data ?? {},
          created_at: new Date().toISOString(),
        },
      }, { maxAttempts: 6 });
    }
  } catch (err) {
    logger.error({ err, type: ev.type }, 'emit failed');
  }
}

registerJob('webhook.deliver', async (payload) => {
  const [hook] = await sql<{ id: string; url: string; secret: string; active: boolean }[]>`
    SELECT id, url, secret, active FROM outgoing_webhooks WHERE id = ${payload.hookId}`;
  if (!hook || !hook.active) return;
  const body = JSON.stringify(payload.event);
  try {
    await assertPublicUrl(hook.url);
    const res = await fetch(hook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'igauto-webhooks/1.0',
        'X-Igauto-Event': payload.event.type,
        'X-Igauto-Signature': 'sha256=' + hmacSha256Hex(hook.secret, body),
      },
      body,
      signal: AbortSignal.timeout(15_000),
      redirect: 'manual',
    });
    await sql`UPDATE outgoing_webhooks SET last_status = ${res.status}, last_error = NULL, last_sent_at = now() WHERE id = ${hook.id}`;
    if (res.status >= 500 || res.status === 429) throw new Error(`HTTP ${res.status}`);
  } catch (err: any) {
    await sql`UPDATE outgoing_webhooks SET last_error = ${String(err?.message ?? err).slice(0, 500)}, last_sent_at = now() WHERE id = ${hook.id}`;
    throw err;
  }
});
