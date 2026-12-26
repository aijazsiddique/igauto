import { sql } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { IgAccountRow, findAccountByIgId, getAccount } from './accounts.js';
import { ContactRow, getContact, refreshProfile, upsertContact } from './contacts.js';
import { emit } from './events.js';
import { candidateAutomations, fireAutomation, getAutomation, handleCommentAutomations, keywordMatch } from './automations.js';
import { handleFlowPayload, handleWaitingInput, resumeWaitingReply } from './flows.js';
import { maybeQueueReply } from './aiAgent.js';
import { recordReply } from './abtests.js';

/** Store raw webhook payload and queue processing. Returns quickly so Meta gets a 200. */
export async function ingestWebhook(payload: any) {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO webhook_events (object, payload) VALUES (${String(payload?.object ?? '')}, ${sql.json(payload)}) RETURNING id`;
  await enqueue('webhook.process', { eventId: row!.id }, { maxAttempts: 3 });
}

registerJob('webhook.process', async ({ eventId }) => {
  const [ev] = await sql<{ id: string; payload: any; status: string }[]>`SELECT id, payload, status FROM webhook_events WHERE id = ${eventId}`;
  if (!ev || ev.status === 'processed') return;
  try {
    await processPayload(ev.payload);
    await sql`UPDATE webhook_events SET status = 'processed', processed_at = now(), error = NULL WHERE id = ${eventId}`;
  } catch (err: any) {
    await sql`UPDATE webhook_events SET status = 'failed', error = ${String(err?.message ?? err).slice(0, 2000)} WHERE id = ${eventId}`;
    throw err;
  }
});

registerJob('contact.fetch_profile', async ({ contactId }) => {
  const c = await getContact(contactId).catch(() => null);
  if (!c) return;
  const a = await getAccount(c.account_id);
  await refreshProfile(a, c, true);
});

registerJob('webhook.echo', async ({ accountId, messaging }) => {
  const account = await getAccount(accountId).catch(() => null);
  if (account) await handleEcho(account, messaging);
});

export async function processPayload(payload: any) {
  if (payload?.object !== 'instagram') return;
  for (const entry of payload.entry ?? []) {
    const account = await findAccountByIgId(String(entry.id));
    if (!account) {
      logger.warn({ igId: entry.id }, 'webhook for unknown account');
      continue;
    }
    for (const m of entry.messaging ?? []) {
      try {
        if (m.message?.is_echo) {
          // Delay echo handling so our own sends are recorded first (dedupe by mid)
          await enqueue('webhook.echo', { accountId: account.id, messaging: m }, { delayMs: 4000, maxAttempts: 2 });
          continue;
        }
        await handleMessaging(account, m);
      } catch (err: any) {
        logger.error({ err: err.message, stack: err.stack }, 'messaging event failed');
      }
    }
    for (const ch of entry.changes ?? []) {
      try {
        if (ch.field === 'comments' || ch.field === 'live_comments') await handleComment(account, ch.value, ch.field === 'live_comments');
        else if (ch.field === 'mentions') await emit({ type: 'mention.received', accountId: account.id, data: ch.value ?? {} });
      } catch (err: any) {
        logger.error({ err: err.message, stack: err.stack }, 'change event failed');
      }
    }
  }
}

async function recordInbound(account: IgAccountRow, contact: ContactRow, m: any, kind: string, text: string | null, payload: any) {
  const mid = m.message?.mid ?? m.postback?.mid ?? null;
  const attachments = m.message?.attachments ?? null;
  const inserted = await sql`
    INSERT INTO messages (account_id, contact_id, direction, mid, text, attachments, payload, kind, source, status, created_at)
    VALUES (${account.id}, ${contact.id}, 'in', ${mid}, ${text}, ${attachments ? sql.json(attachments) : null},
      ${payload ? sql.json(payload) : null}, ${kind}, 'user', 'received', ${m.timestamp ? new Date(Number(m.timestamp)) : new Date()})
    ON CONFLICT DO NOTHING RETURNING id`;
  if (!inserted.length) return false; // duplicate delivery
  const KIND_PREVIEW: Record<string, string> = {
    story_mention: 'Mentioned you in their story',
    story_reply: 'Replied to your story',
    media: 'Sent an attachment',
    referral: 'Opened your ig.me link',
    postback: 'Tapped a button',
    quick_reply: 'Tapped a quick reply',
  };
  const preview = (text ?? KIND_PREVIEW[kind] ?? `[${kind}]`).slice(0, 120);
  await sql`
    UPDATE contacts SET last_inbound_at = now(), last_interaction_at = now(), unread_count = unread_count + 1,
      last_message_preview = ${preview}, updated_at = now()
    WHERE id = ${contact.id}`;
  await emit({ type: 'message.received', accountId: account.id, contactId: contact.id, data: { mid, kind, text, attachments, igsid: contact.igsid, username: contact.username } });
  return true;
}

function automationAllowed(account: IgAccountRow, contact: ContactRow) {
  if (!account.automation_enabled) return false;
  if (contact.automation_paused_until && new Date(contact.automation_paused_until).getTime() > Date.now()) return false;
  return true;
}

export async function handleMessaging(account: IgAccountRow, m: any) {
  const igsid = String(m.sender?.id ?? '');
  if (!igsid || igsid === account.ig_id || igsid === account.app_scoped_id) return;
  const { contact: c0, created } = await upsertContact(account.id, igsid, { source: 'dm' });
  let contact = c0;

  // Reactions / seen: record lightly, no automation
  if (m.read) return;
  if (m.reaction) {
    await sql`
      INSERT INTO messages (account_id, contact_id, direction, text, payload, kind, source, status)
      VALUES (${account.id}, ${contact.id}, 'in', ${`reacted ${m.reaction.emoji ?? m.reaction.reaction ?? ''}`}, ${sql.json(m.reaction)}, 'reaction', 'user', 'received')`;
    return;
  }

  const msg = m.message;
  const postback = m.postback;
  const referral = m.referral ?? msg?.referral ?? postback?.referral;
  let kind = 'text';
  let text: string | null = msg?.text ?? null;
  const attachments: any[] = msg?.attachments ?? [];
  const storyMention = attachments.find((a) => a?.type === 'story_mention');
  const storyReply = msg?.reply_to?.story;
  if (postback) {
    kind = 'postback';
    text = postback.title ?? postback.payload ?? null;
  } else if (msg?.quick_reply) kind = 'quick_reply';
  else if (storyMention) kind = 'story_mention';
  else if (storyReply) kind = 'story_reply';
  else if (attachments.length) kind = 'media';
  else if (referral && !msg) kind = 'referral';
  if (msg?.is_deleted) return;

  const fresh = await recordInbound(account, contact, m, kind, text, postback ?? msg?.quick_reply ?? (storyReply ? { story: storyReply } : referral ? { referral } : null));
  if (!fresh && kind !== 'referral') return;
  // A/B tests: a DM or button tap after a test message counts as a reply for that version
  if (fresh && kind !== 'referral') await recordReply(contact.id);
  contact = await getContact(contact.id);
  // Fetch name / follow status once so the first reply can be personalised
  if (!contact.profile_fetched_at) contact = await refreshProfile(account, contact, true);

  if (!automationAllowed(account, contact)) return;

  // 1) Buttons and quick replies we generated
  const payload: string | undefined = postback?.payload ?? msg?.quick_reply?.payload;
  if (payload) {
    if (await handleFlowPayload(account, contact, payload, text ?? undefined)) return;
    if (payload.startsWith('IB|')) {
      const auto = await getAutomation(payload.slice(3)).catch(() => null);
      if (auto?.active && auto.workspace_id === account.workspace_id) await fireAutomation(auto, account, contact, { trigger: 'ice_breaker', text: text ?? undefined });
      return;
    }
  }

  // 2) ig.me referral links
  if (referral?.ref) {
    const autos = await candidateAutomations(account, ['ref_url']);
    const a = autos.find((x) => (x.config.ref ?? '').toLowerCase() === String(referral.ref).toLowerCase());
    if (a) {
      await fireAutomation(a, account, contact, { trigger: 'ref_url', text: referral.ref });
      return;
    }
  }

  // 3) Story mention
  if (storyMention) {
    const autos = await candidateAutomations(account, ['story_mention']);
    for (const a of autos) if (await fireAutomation(a, account, contact, { trigger: 'story_mention' })) return;
    return;
  }

  // 4) Story reply
  if (storyReply) {
    const autos = await candidateAutomations(account, ['story_reply']);
    for (const a of autos) {
      const kws = a.config.keywords ?? [];
      if (!keywordMatch(text ?? '', kws, kws.length ? (a.config.match ?? 'contains') : 'any')) continue;
      if (await fireAutomation(a, account, contact, { trigger: 'story_reply', text: text ?? undefined })) return;
    }
    // fall through to keyword/default handling for the text
  }

  // 5) Waiting for typed input
  if (text && (await handleWaitingInput(account, contact, text))) return;

  // 6) DM keywords
  if (text) {
    const autos = await candidateAutomations(account, ['dm_keyword']);
    for (const a of autos) {
      if (!keywordMatch(text, a.config.keywords, a.config.match ?? 'contains')) continue;
      if (await fireAutomation(a, account, contact, { trigger: 'dm_keyword', text })) return;
    }
  }

  // 7) Paused flows waiting for the user to reply (after a private reply)
  if (await resumeWaitingReply(contact)) return;

  // 8) AI assistant answers text that no flow or keyword automation handled (welcome and default replies are skipped while it is on)
  if (text && (await maybeQueueReply(account, contact))) return;

  // 9) Welcome (first message ever)
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM messages WHERE contact_id = ${contact.id} AND direction = 'in' AND kind NOT IN ('reaction')`;
  if (created || n <= 1) {
    const autos = await candidateAutomations(account, ['welcome']);
    for (const a of autos) if (await fireAutomation(a, account, contact, { trigger: 'welcome', text: text ?? undefined })) return;
  }

  // 10) Default reply
  const defs = await candidateAutomations(account, ['default_reply']);
  for (const a of defs) if (await fireAutomation(a, account, contact, { trigger: 'default_reply', text: text ?? undefined })) return;
}

export async function handleComment(account: IgAccountRow, v: any, live = false) {
  const fromId = String(v?.from?.id ?? '');
  const commentId = String(v?.id ?? '');
  if (!fromId || !commentId) return;
  if (fromId === account.ig_id || fromId === account.app_scoped_id) return; // our own replies
  const text = String(v.text ?? '');
  const mediaId = v.media?.id ? String(v.media.id) : undefined;
  const inserted = await sql`
    INSERT INTO comments (id, account_id, media_id, parent_id, from_id, from_username, text)
    VALUES (${commentId}, ${account.id}, ${mediaId ?? null}, ${v.parent_id ?? null}, ${fromId}, ${v.from?.username ?? null}, ${text})
    ON CONFLICT (id) DO NOTHING RETURNING id`;
  if (!inserted.length) return;
  const { contact } = await upsertContact(account.id, fromId, { username: v.from?.username ?? null, source: live ? 'live_comment' : 'comment' });
  await sql`UPDATE contacts SET last_interaction_at = now() WHERE id = ${contact.id}`;
  await emit({ type: 'comment.received', accountId: account.id, contactId: contact.id, data: { comment_id: commentId, media_id: mediaId, text, username: v.from?.username, live } });
  if (!automationAllowed(account, contact)) return;
  await handleCommentAutomations(account, contact, { id: commentId, text, mediaId, parentId: v.parent_id, live });
}

/** Echo of a message sent by the business (from our API or from the Instagram app) */
export async function handleEcho(account: IgAccountRow, m: any) {
  const igsid = String(m.recipient?.id ?? '');
  const mid = m.message?.mid;
  if (!igsid || !mid) return;
  const exists = await sql`SELECT 1 FROM messages WHERE account_id = ${account.id} AND mid = ${mid}`;
  if (exists.length) return;
  const { contact } = await upsertContact(account.id, igsid, { source: 'dm' });
  const text = m.message?.text ?? (m.message?.attachments?.length ? '[media]' : null);
  await sql`
    INSERT INTO messages (account_id, contact_id, direction, mid, text, attachments, kind, source, status)
    VALUES (${account.id}, ${contact.id}, 'out', ${mid}, ${text}, ${m.message?.attachments ? sql.json(m.message.attachments) : null}, 'text', 'instagram_app', 'sent')
    ON CONFLICT DO NOTHING`;
  await sql`UPDATE contacts SET last_outbound_at = now(), last_interaction_at = now(), last_message_preview = ${(text || 'You sent an attachment').slice(0, 120)} WHERE id = ${contact.id}`;
}
