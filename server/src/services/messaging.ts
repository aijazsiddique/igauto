import { sql } from '../db.js';
import { GraphError } from '../graph.js';
import { HttpError } from '../util/errors.js';
import { IgAccountRow, clientFor, handleGraphError } from './accounts.js';
import { ContactRow, inHumanAgentWindow, inWindow } from './contacts.js';
import { emit } from './events.js';
import { accountInWs } from '../context.js';
import { markSent, trackLinks } from './abtests.js';

export interface Button {
  id?: string;
  title: string;
  type: 'url' | 'postback';
  url?: string;
  payload?: string;
}

export interface Card {
  id?: string;
  title: string;
  subtitle?: string;
  image_url?: string;
  url?: string;
  buttons?: Button[];
}

/** Rich message definition used by flows, automations, broadcasts, inbox, API and MCP */
export interface MessageData {
  text?: string;
  buttons?: Button[];
  quick_replies?: { id?: string; title: string; payload?: string }[];
  media?: { type: 'image' | 'video' | 'audio' | 'file'; url: string }[];
  cards?: Card[];
}

export type Vars = Record<string, string>;

export function contactVars(c: ContactRow, account?: Pick<IgAccountRow, 'username'>): Vars {
  const name = c.name ?? '';
  const v: Vars = {
    first_name: name.split(/\s+/)[0] || c.username || 'there',
    name: name || c.username || '',
    username: c.username ?? '',
    account_username: account?.username ?? '',
  };
  for (const [k, val] of Object.entries(c.custom_fields ?? {})) v[`field.${k}`] = String(val ?? '');
  return v;
}

export function interpolate(s: string, vars: Vars): string {
  return s.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*(?:\|\s*([^}]*))?\}\}/g, (_m, key: string, fallback?: string) => {
    const v = vars[key];
    return v !== undefined && v !== '' ? v : (fallback ?? '').trim();
  });
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function renderButton(b: Button, vars: Vars, payloadFor: (b: Button) => string) {
  const title = clip(interpolate(b.title, vars), 20);
  if (b.type === 'url') return { type: 'web_url', url: interpolate(b.url ?? '', vars), title };
  return { type: 'postback', title, payload: payloadFor(b) };
}

export interface RenderedPart {
  message: any;
  preview: string;
  kind: string;
}

/**
 * Turn MessageData into one or more Instagram Send API "message" objects.
 * Order: media → cards → text (with buttons as button template, or quick replies).
 */
export function renderMessage(
  data: MessageData,
  vars: Vars,
  payloadFor: (b: { id?: string; payload?: string }, kind: 'button' | 'quick_reply') => string = (b) => b.payload ?? 'IGA_NOOP',
): RenderedPart[] {
  const parts: RenderedPart[] = [];
  for (const m of data.media ?? []) {
    if (!m?.url) continue;
    const url = interpolate(m.url, vars);
    if (m.type === 'image') parts.push({ message: { attachment: { type: 'image', payload: { url } } }, preview: '[image]', kind: 'media' });
    else parts.push({ message: { attachment: { type: m.type, payload: { url } } }, preview: `[${m.type}]`, kind: 'media' });
  }
  const cards = (data.cards ?? []).filter((c) => c?.title).slice(0, 10);
  if (cards.length) {
    parts.push({
      kind: 'template',
      preview: `[cards] ${cards.map((c) => c.title).join(', ')}`,
      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements: cards.map((c) => {
              const el: any = { title: clip(interpolate(c.title, vars), 80) };
              if (c.subtitle) el.subtitle = clip(interpolate(c.subtitle, vars), 80);
              if (c.image_url) el.image_url = interpolate(c.image_url, vars);
              if (c.url) el.default_action = { type: 'web_url', url: interpolate(c.url, vars) };
              const btns = (c.buttons ?? []).filter((b) => b?.title).slice(0, 3);
              if (btns.length) el.buttons = btns.map((b) => renderButton(b, vars, (x) => payloadFor(x, 'button')));
              return el;
            }),
          },
        },
      },
    });
  }
  const text = data.text ? interpolate(data.text, vars).trim() : '';
  const buttons = (data.buttons ?? []).filter((b) => b?.title).slice(0, 3);
  const qrs = (data.quick_replies ?? []).filter((q) => q?.title).slice(0, 13);
  if (text) {
    if (buttons.length) {
      parts.push({
        kind: 'template',
        preview: text,
        message: {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'button',
              text: clip(text, 640),
              buttons: buttons.map((b) => renderButton(b, vars, (x) => payloadFor(x, 'button'))),
            },
          },
        },
      });
    } else {
      const message: any = { text: clip(text, 1000) };
      if (qrs.length) {
        message.quick_replies = qrs.map((q) => ({
          content_type: 'text',
          title: clip(interpolate(q.title, vars), 20),
          payload: payloadFor(q, 'quick_reply'),
        }));
      }
      parts.push({ message, preview: text, kind: 'text' });
    }
  }
  return parts;
}

export type SendSource = 'automation' | 'inbox' | 'api' | 'mcp' | 'broadcast' | 'ai' | 'sales' | 'giveaway';

export interface SendOptions {
  source: SendSource;
  commentId?: string;        // private reply to a comment (only one message allowed)
  humanAgent?: boolean;      // use HUMAN_AGENT tag (7-day window, needs permission)
  ignoreWindow?: boolean;
  automationId?: string | null;
  flowId?: string | null;
  /** A/B test assignments this message belongs to: link buttons are counted and the person counts as reached */
  abAssignmentIds?: string[];
}

export class OutsideWindowError extends HttpError {
  constructor(msg = 'Outside the 24-hour messaging window: Instagram only lets you message people within 24 hours of their last message to you.') {
    super(409, msg);
  }
}

/** Send one rendered part and record it. Returns IG message id. */
export async function sendPart(account: IgAccountRow, contact: ContactRow, part: RenderedPart, opts: SendOptions): Promise<string | null> {
  const client = clientFor(account);
  const recipient = opts.commentId ? { comment_id: opts.commentId } : { id: contact.igsid };
  const extra: Record<string, unknown> = {};
  if (opts.humanAgent && !opts.commentId) {
    extra.messaging_type = 'MESSAGE_TAG';
    extra.tag = 'HUMAN_AGENT';
  }
  try {
    const res = await client.sendMessage(recipient, part.message, extra);
    const mid = res?.message_id ?? null;
    await sql`
      INSERT INTO messages (account_id, contact_id, direction, mid, text, payload, kind, source, status)
      VALUES (${account.id}, ${contact.id}, 'out', ${mid}, ${part.preview}, ${sql.json(part.message)},
        ${opts.commentId ? 'comment_reply' : part.kind}, ${opts.source}, 'sent')
      ON CONFLICT DO NOTHING`;
    await sql`UPDATE contacts SET last_outbound_at = now(), last_interaction_at = now(), last_message_preview = ${clip(part.preview, 120)}, updated_at = now() WHERE id = ${contact.id}`;
    await emit({
      type: 'message.sent',
      accountId: account.id,
      contactId: contact.id,
      automationId: opts.automationId ?? null,
      flowId: opts.flowId ?? null,
      data: { mid, text: part.preview, source: opts.source, private_reply: !!opts.commentId },
    });
    return mid;
  } catch (err: any) {
    await sql`
      INSERT INTO messages (account_id, contact_id, direction, text, payload, kind, source, status, error)
      VALUES (${account.id}, ${contact.id}, 'out', ${part.preview}, ${sql.json(part.message)}, ${part.kind}, ${opts.source}, 'failed', ${String(err?.message ?? err).slice(0, 1000)})`;
    await handleGraphError(account, err);
    if (err instanceof GraphError && err.isWindowError) throw new OutsideWindowError(err.message);
    throw err;
  }
}

/**
 * Send MessageData to a contact respecting Instagram rules.
 * - commentId: private reply; only the main part (text/buttons or card) is sent.
 * - otherwise requires the 24h window (or 7 days with humanAgent).
 */
export async function sendMessageData(
  account: IgAccountRow,
  contact: ContactRow,
  data: MessageData,
  opts: SendOptions,
  payloadFor?: Parameters<typeof renderMessage>[2],
): Promise<string[]> {
  const parts = renderMessage(data, contactVars(contact, account), payloadFor);
  if (!parts.length) throw new HttpError(400, 'Message is empty');
  const ab = opts.abAssignmentIds?.length ? opts.abAssignmentIds : null;
  if (opts.commentId) {
    // Private replies allow exactly one message: send the most important part.
    const main = parts.find((p) => p.kind === 'text' || p.kind === 'template') ?? parts[0]!;
    if (ab) await trackLinks([main], ab);
    const mid = await sendPart(account, contact, main, opts);
    await sql`UPDATE comments SET dm_sent = true WHERE id = ${opts.commentId}`;
    if (ab) await markSent(ab);
    return mid ? [mid] : [];
  }
  if (!opts.ignoreWindow) {
    const ok = opts.humanAgent ? inHumanAgentWindow(contact) : inWindow(contact);
    if (!ok) throw new OutsideWindowError();
  }
  if (ab) await trackLinks(parts, ab);
  const ids: string[] = [];
  let sentAny = false;
  try {
    for (const p of parts) {
      const mid = await sendPart(account, contact, p, opts);
      sentAny = true;
      if (mid) ids.push(mid);
    }
  } finally {
    if (ab && sentAny) await markSent(ab);
  }
  return ids;
}

export async function listMessages(contactId: string, limit = 50, before?: string) {
  const rows = await sql`
    SELECT id, direction, mid, text, attachments, kind, source, status, error, payload, created_at
    FROM messages WHERE contact_id = ${contactId} AND ${accountInWs('account_id')}
      AND (${before ?? null}::timestamptz IS NULL OR created_at < ${before ?? null}::timestamptz)
    ORDER BY created_at DESC LIMIT ${Math.min(limit, 200)}`;
  return rows.reverse();
}

export async function listConversations(opts: { accountId?: string; unreadOnly?: boolean; search?: string; limit?: number; offset?: number }) {
  const search = opts.search ? `%${opts.search.toLowerCase()}%` : null;
  return sql`
    SELECT c.id, c.account_id, c.igsid, c.username, c.name, c.profile_pic, c.last_interaction_at, c.last_inbound_at,
      c.unread_count, c.last_message_preview, c.automation_paused_until, a.username AS account_username,
      (c.last_inbound_at > now() - interval '24 hours') AS in_window
    FROM contacts c JOIN ig_accounts a ON a.id = c.account_id
    WHERE EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id)
      AND (${opts.accountId ?? null}::uuid IS NULL OR c.account_id = ${opts.accountId ?? null}::uuid)
      AND ${accountInWs('c.account_id')}
      AND (${!!opts.unreadOnly} = false OR c.unread_count > 0)
      AND (${search}::text IS NULL OR lower(coalesce(c.username,'')) LIKE ${search} OR lower(coalesce(c.name,'')) LIKE ${search})
    ORDER BY c.last_interaction_at DESC NULLS LAST
    LIMIT ${Math.min(opts.limit ?? 50, 200)} OFFSET ${opts.offset ?? 0}`;
}

export async function markRead(contactId: string) {
  await sql`UPDATE contacts SET unread_count = 0 WHERE id = ${contactId} AND ${accountInWs('account_id')}`;
}
