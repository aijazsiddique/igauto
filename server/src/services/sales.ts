import crypto from 'node:crypto';
import { z } from 'zod';
import { sql } from '../db.js';
import { config } from '../config.js';
import { decrypt, encrypt, randomToken, safeEqual } from '../crypto.js';
import { HttpError } from '../util/errors.js';
import { enqueue, registerJob } from '../jobs.js';
import { logger } from '../logger.js';
import { inWs, requireWs } from '../context.js';
import { IgAccountRow, getAccount } from './accounts.js';
import { ContactRow, addTag, getContact, inWindow, setField } from './contacts.js';
import { MessageData, OutsideWindowError, sendMessageData } from './messaging.js';
import { emit } from './events.js';
import { createFlow, getFlow, startFlow } from './flows.js';
import { attributeOrder } from './abtests.js';
import { createAutomation } from './automations.js';

/**
 * Selling digital products (PDFs, templates...) in DMs: a flow step sends a personal checkout link,
 * the payment provider tells igauto when it is paid (webhook), then the buyer is tagged and gets the download.
 * Supported: Stripe Payment Links / Checkout, Lemon Squeezy, Gumroad, Whop, Polar, and any other provider through a signed generic webhook (n8n, Zapier, Make).
 */

export interface ProductRow {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  price_text: string;
  checkout_url: string;
  delivery_url: string;
  delivery_message: string;
  buyer_tag: string;
  paid_flow_id: string | null;
  active: boolean;
  created_at: Date;
}

export interface OrderRow {
  id: string;
  workspace_id: string;
  product_id: string | null;
  account_id: string | null;
  contact_id: string | null;
  ref: string;
  email: string | null;
  status: string;
  amount: string | null;
  currency: string | null;
  provider: string | null;
  provider_order_id: string | null;
  paid_at: Date | null;
  delivery_status: string | null;
  raw: any;
  created_at: Date;
}

const httpsUrl = z.string().trim().url().max(2000).refine((u) => /^https:\/\//i.test(u), 'Use an https:// link');

const productInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  price_text: z.string().trim().max(40).optional(),
  checkout_url: httpsUrl,
  delivery_url: z.union([httpsUrl, z.literal('')]).optional(),
  delivery_message: z.string().max(900).optional(),
  buyer_tag: z.string().trim().min(1).max(64).optional(),
  paid_flow_id: z.string().uuid().nullable().optional(),
  active: z.boolean().optional(),
});

export async function listProducts() {
  return sql`
    SELECT p.*, f.name AS paid_flow_name,
      (SELECT count(*)::int FROM orders o WHERE o.product_id = p.id AND o.status = 'paid') AS paid_orders,
      (SELECT count(*)::int FROM orders o WHERE o.product_id = p.id) AS orders,
      (SELECT coalesce(sum(o.amount), 0)::float FROM orders o WHERE o.product_id = p.id AND o.status = 'paid') AS revenue
    FROM products p LEFT JOIN flows f ON f.id = p.paid_flow_id
    WHERE ${inWs('p.workspace_id')} ORDER BY p.created_at DESC`;
}

export async function getProduct(id: string): Promise<ProductRow> {
  const [p] = await sql<ProductRow[]>`SELECT * FROM products WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!p) throw new HttpError(404, 'Product not found');
  return p;
}

export async function createProduct(raw: unknown) {
  const i = productInput.parse(raw);
  if (i.paid_flow_id) await getFlow(i.paid_flow_id);
  const [p] = await sql<ProductRow[]>`
    INSERT INTO products (workspace_id, name, description, price_text, checkout_url, delivery_url, delivery_message, buyer_tag, paid_flow_id, active)
    VALUES (${requireWs()}, ${i.name}, ${i.description ?? ''}, ${i.price_text ?? ''}, ${i.checkout_url}, ${i.delivery_url ?? ''},
      ${i.delivery_message ?? ''}, ${i.buyer_tag ?? 'buyer'}, ${i.paid_flow_id ?? null}, ${i.active ?? true})
    RETURNING *`;
  return p!;
}

export async function updateProduct(id: string, raw: unknown) {
  const cur = await getProduct(id);
  const i = productInput.partial().parse(raw);
  if (i.paid_flow_id) await getFlow(i.paid_flow_id);
  const m = { ...cur, ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) } as ProductRow;
  const [p] = await sql<ProductRow[]>`
    UPDATE products SET name = ${m.name}, description = ${m.description}, price_text = ${m.price_text}, checkout_url = ${m.checkout_url},
      delivery_url = ${m.delivery_url}, delivery_message = ${m.delivery_message}, buyer_tag = ${m.buyer_tag},
      paid_flow_id = ${m.paid_flow_id}, active = ${m.active}, updated_at = now()
    WHERE id = ${id} RETURNING *`;
  return p!;
}

export async function deleteProduct(id: string) {
  await getProduct(id);
  const used = await sql`SELECT name FROM flows WHERE workspace_id = (SELECT workspace_id FROM products WHERE id = ${id})
    AND graph::text LIKE ${'%' + id + '%'} LIMIT 3`;
  if (used.length) throw new HttpError(409, `Used in flow "${used.map((f: any) => f.name).join('", "')}". Remove the checkout step there first.`);
  await sql`DELETE FROM products WHERE id = ${id}`;
  return { ok: true };
}

// ---------------------------------------------------------------- checkout links

export function newRef() {
  // letters and digits only: Stripe's client_reference_id and every other provider accept it
  return 'ig' + crypto.randomBytes(9).toString('hex');
}

/** Add the order reference (and the buyer's email when known) to the checkout link in the way each provider reads it back. */
export function personalLink(checkoutUrl: string, ref: string, email?: string | null): string {
  const u = new URL(checkoutUrl);
  const host = u.hostname.toLowerCase();
  if (host.endsWith('stripe.com')) {
    u.searchParams.set('client_reference_id', ref);
    if (email) u.searchParams.set('prefilled_email', email);
  } else if (host.endsWith('lemonsqueezy.com')) {
    u.searchParams.set('checkout[custom][igauto_ref]', ref);
    if (email) u.searchParams.set('checkout[email]', email);
  } else if (host === 'polar.sh' || host.endsWith('.polar.sh')) {
    // Polar checkout links copy reference_id into the order's metadata
    u.searchParams.set('reference_id', ref);
    if (email) u.searchParams.set('customer_email', email);
  } else if (host === 'whop.com' || host.endsWith('.whop.com')) {
    // Whop checkout links take no reference: the payment is matched by the email the buyer uses
  } else if (host.endsWith('gumroad.com') || host === 'gum.co') {
    u.searchParams.set('igauto_ref', ref);
    if (email) u.searchParams.set('email', email);
  } else {
    u.searchParams.set('igauto_ref', ref);
    if (email) u.searchParams.set('email', email);
  }
  return u.toString();
}

function validEmail(v: unknown): string | null {
  const s = String(v ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 200 ? s : null;
}

/** Create (or reuse) a pending order and build the DM with the personal checkout button. */
export async function checkoutMessage(
  account: IgAccountRow,
  contact: ContactRow,
  productId: string,
  opts: { text?: string; buttonTitle?: string; flowId?: string } = {},
): Promise<MessageData> {
  const [product] = await sql<ProductRow[]>`SELECT * FROM products WHERE id = ${productId} AND workspace_id = ${account.workspace_id}`;
  if (!product) throw new HttpError(404, 'Product not found');
  if (!product.active) throw new HttpError(409, `Product "${product.name}" is turned off`);
  const email = validEmail(contact.custom_fields?.email);
  let [order] = await sql<OrderRow[]>`
    SELECT * FROM orders WHERE contact_id = ${contact.id} AND product_id = ${product.id} AND status = 'pending'
      AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 1`;
  if (order) {
    if (email && order.email !== email) await sql`UPDATE orders SET email = ${email}, updated_at = now() WHERE id = ${order.id}`;
  } else {
    [order] = await sql<OrderRow[]>`
      INSERT INTO orders (workspace_id, product_id, account_id, contact_id, ref, email)
      VALUES (${account.workspace_id}, ${product.id}, ${account.id}, ${contact.id}, ${newRef()}, ${email}) RETURNING *`;
    await emit({ type: 'order.created', accountId: account.id, contactId: contact.id, flowId: opts.flowId ?? null, data: { order_id: order!.id, product: product.name, ref: order!.ref } });
  }
  const fill = (s: string) => s.replace(/\{\{\s*product_name\s*\}\}/g, product.name).replace(/\{\{\s*price\s*\}\}/g, product.price_text);
  const text = fill(opts.text?.trim() || `Here's your link for ${product.name}${product.price_text ? ` (${product.price_text})` : ''} 👇`);
  return {
    text,
    buttons: [{ id: 'buy', title: (opts.buttonTitle?.trim() || 'Buy now').slice(0, 20), type: 'url', url: personalLink(product.checkout_url, order!.ref, email ?? order!.email) }],
  };
}

// ---------------------------------------------------------------- orders

export async function listOrders(opts: { status?: string; productId?: string; search?: string; limit?: number } = {}) {
  const search = opts.search ? `%${opts.search.toLowerCase()}%` : null;
  return sql`
    SELECT o.id, o.ref, o.status, o.email, o.amount::float AS amount, o.currency, o.provider, o.provider_order_id, o.paid_at,
      o.delivery_status, o.delivery_error, o.delivered_at, o.created_at, o.product_id, o.contact_id, o.account_id,
      p.name AS product_name, c.username, c.name AS contact_name, a.username AS account_username
    FROM orders o LEFT JOIN products p ON p.id = o.product_id LEFT JOIN contacts c ON c.id = o.contact_id LEFT JOIN ig_accounts a ON a.id = o.account_id
    WHERE ${inWs('o.workspace_id')}
      AND (${opts.status ?? null}::text IS NULL OR o.status = ${opts.status ?? null})
      AND (${opts.productId ?? null}::uuid IS NULL OR o.product_id = ${opts.productId ?? null}::uuid)
      AND (${search}::text IS NULL OR lower(coalesce(o.email, '')) LIKE ${search} OR lower(coalesce(c.username, '')) LIKE ${search} OR o.ref LIKE ${search})
    ORDER BY o.created_at DESC LIMIT ${Math.min(Math.max(opts.limit ?? 100, 1), 500)}`;
}

export async function getOrder(id: string): Promise<OrderRow> {
  const [o] = await sql<OrderRow[]>`SELECT * FROM orders WHERE id = ${id} AND ${inWs('workspace_id')}`;
  if (!o) throw new HttpError(404, 'Order not found');
  return o;
}

export async function salesSummary(days = 30) {
  const [s] = await sql`
    SELECT count(*) FILTER (WHERE status = 'paid')::int AS paid, count(*) FILTER (WHERE status = 'pending')::int AS pending,
      count(*)::int AS links_sent, coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)::float AS revenue,
      (array_agg(DISTINCT currency) FILTER (WHERE status = 'paid' AND currency IS NOT NULL))[1:3] AS currencies
    FROM orders WHERE ${inWs('workspace_id')} AND created_at > now() - make_interval(days => ${Math.min(Math.max(days, 1), 3650)}::int)`;
  return s;
}

interface PaymentEvent {
  kind: 'paid' | 'refunded' | 'ignore';
  ref?: string | null;
  email?: string | null;
  amount?: number | null;
  currency?: string | null;
  providerOrderId?: string | null;
  /** for refunds that only know the payment */
  paymentRef?: string | null;
  raw: any;
}

/** Apply a payment to the right order. Returns what happened, for the provider's webhook log. */
export async function applyPayment(workspaceId: string, provider: string, ev: PaymentEvent): Promise<string> {
  if (ev.kind === 'ignore') return 'ignored';
  if (ev.kind === 'refunded') {
    const r = await sql`
      UPDATE orders SET status = 'refunded', updated_at = now()
      WHERE workspace_id = ${workspaceId} AND status = 'paid' AND (
        (${ev.ref ?? null}::text IS NOT NULL AND ref = ${ev.ref ?? null}) OR
        (${ev.providerOrderId ?? null}::text IS NOT NULL AND provider = ${provider} AND provider_order_id = ${ev.providerOrderId ?? null}) OR
        (${ev.paymentRef ?? null}::text IS NOT NULL AND raw->>'payment_intent' = ${ev.paymentRef ?? null}))
      RETURNING id`;
    return r.length ? 'refunded' : 'refund for an unknown order';
  }
  const email = validEmail(ev.email);
  if (ev.providerOrderId) {
    const dup = await sql`SELECT 1 FROM orders WHERE workspace_id = ${workspaceId} AND provider = ${provider} AND provider_order_id = ${ev.providerOrderId} AND status = 'paid'`;
    if (dup.length) return 'already recorded';
  }
  let [order] = ev.ref
    ? await sql<OrderRow[]>`SELECT * FROM orders WHERE workspace_id = ${workspaceId} AND ref = ${ev.ref}`
    : [];
  if (!order && email) {
    [order] = await sql<OrderRow[]>`
      SELECT * FROM orders WHERE workspace_id = ${workspaceId} AND status = 'pending' AND lower(email) = ${email}
      ORDER BY created_at DESC LIMIT 1`;
  }
  if (order?.status === 'paid') return 'already recorded';
  if (!order) {
    // No link of ours was used: match the buyer by the email they gave in DMs, else keep it as an unmatched order
    const [contact] = email
      ? await sql<{ id: string; account_id: string }[]>`
          SELECT c.id, c.account_id FROM contacts c JOIN ig_accounts a ON a.id = c.account_id
          WHERE a.workspace_id = ${workspaceId} AND lower(c.custom_fields->>'email') = ${email}
          ORDER BY c.last_interaction_at DESC NULLS LAST LIMIT 1`
      : [];
    [order] = await sql<OrderRow[]>`
      INSERT INTO orders (workspace_id, account_id, contact_id, ref, email)
      VALUES (${workspaceId}, ${contact?.account_id ?? null}, ${contact?.id ?? null}, ${newRef()}, ${email}) RETURNING *`;
  }
  const raw = ev.raw && typeof ev.raw === 'object' ? ev.raw : {};
  const updated = await sql<OrderRow[]>`
    UPDATE orders SET status = 'paid', paid_at = now(), email = coalesce(${email}, email), amount = ${ev.amount ?? null},
      currency = ${ev.currency ? ev.currency.toUpperCase().slice(0, 8) : null}, provider = ${provider},
      provider_order_id = ${ev.providerOrderId ?? null}, raw = ${sql.json(raw)}, updated_at = now()
    WHERE id = ${order!.id} AND status <> 'paid' RETURNING *`;
  if (!updated.length) return 'already recorded';
  const o = updated[0]!;
  await attributeOrder(o.id, o.contact_id);
  await emit({ type: 'order.paid', accountId: o.account_id, contactId: o.contact_id, workspaceId, data: { order_id: o.id, ref: o.ref, email: o.email, amount: ev.amount ?? null, currency: o.currency, provider, product_id: o.product_id } });
  await enqueue('order.deliver', { orderId: o.id }, { maxAttempts: 3 });
  return o.contact_id ? 'paid' : 'paid (no matching Instagram contact)';
}

/** Tag the buyer and send the download (or start the after-purchase flow) if Instagram still allows a message. */
export async function deliverOrder(orderId: string): Promise<string> {
  const [o] = await sql<OrderRow[]>`SELECT * FROM orders WHERE id = ${orderId}`;
  if (!o || o.status !== 'paid') return 'not paid';
  if (!o.contact_id) {
    await sql`UPDATE orders SET delivery_status = 'skipped', delivery_error = 'No Instagram contact matched this payment' WHERE id = ${o.id}`;
    return 'skipped';
  }
  const contact = await getContact(o.contact_id);
  const account = await getAccount(contact.account_id);
  const [product] = o.product_id ? await sql<ProductRow[]>`SELECT * FROM products WHERE id = ${o.product_id}` : [];
  await addTag(contact, product?.buyer_tag || 'buyer');
  if (o.email && !validEmail(contact.custom_fields?.email)) await setField(contact, 'email', o.email);
  const fresh = await getContact(contact.id);
  let status = 'sent';
  let error: string | null = null;
  try {
    if (product?.paid_flow_id) {
      if (!inWindow(fresh)) throw new OutsideWindowError();
      await startFlow(product.paid_flow_id, account, fresh, { trigger: 'order_paid' });
    } else if (product && (product.delivery_message.trim() || product.delivery_url)) {
      const md: MessageData = { text: product.delivery_message.trim() || `Thank you for buying ${product.name}! 🎉 Here is your download:` };
      if (product.delivery_url) md.buttons = [{ id: 'dl', title: 'Download', type: 'url', url: product.delivery_url }];
      await sendMessageData(account, fresh, md, { source: 'sales' });
    } else {
      status = 'skipped';
      error = 'No download link or after-purchase message set on the product';
    }
  } catch (err: any) {
    if (err instanceof OutsideWindowError) {
      status = 'outside_window';
      error = 'More than 24 hours since their last message, so Instagram does not allow a DM. The payment provider’s own receipt email still reaches them.';
    } else {
      status = 'failed';
      error = String(err?.message ?? err).slice(0, 500);
      logger.warn({ err: error, order: o.id }, 'order delivery failed');
    }
  }
  await sql`UPDATE orders SET delivery_status = ${status}, delivery_error = ${error}, delivered_at = ${status === 'sent' ? new Date() : null}, updated_at = now() WHERE id = ${o.id}`;
  return status;
}

registerJob('order.deliver', async ({ orderId }) => {
  await deliverOrder(orderId);
});

export async function markPaidManually(id: string) {
  const o = await getOrder(id);
  if (o.status === 'paid') throw new HttpError(409, 'Order is already paid');
  // applyPayment queues the delivery (tag + download message) right away
  const result = await applyPayment(o.workspace_id, 'manual', { kind: 'paid', ref: o.ref, email: o.email, raw: { marked_by: 'manual' } });
  return { result, order: await getOrder(id) };
}

export async function redeliver(id: string) {
  const o = await getOrder(id);
  if (o.status !== 'paid') throw new HttpError(409, 'Only paid orders can be delivered');
  const status = await deliverOrder(o.id);
  return { delivery_status: status, order: await getOrder(id) };
}

export async function cancelOrder(id: string) {
  const o = await getOrder(id);
  if (o.status !== 'pending') throw new HttpError(409, 'Only pending orders can be cancelled');
  await sql`UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = ${id}`;
  return getOrder(id);
}

// ---------------------------------------------------------------- payment settings

export interface PaymentSettingsRow {
  id: string;
  payment_token: string | null;
  stripe_secret_enc: string | null;
  lemonsqueezy_secret_enc: string | null;
  generic_secret_enc: string | null;
  whop_secret_enc: string | null;
  polar_secret_enc: string | null;
}

const paymentCols = () => sql`id, payment_token, stripe_secret_enc, lemonsqueezy_secret_enc, generic_secret_enc, whop_secret_enc, polar_secret_enc`;

async function ensurePaymentSecrets(workspaceId: string): Promise<PaymentSettingsRow> {
  const [w] = await sql<PaymentSettingsRow[]>`SELECT ${paymentCols()} FROM workspaces WHERE id = ${workspaceId}`;
  if (!w) throw new HttpError(404, 'Workspace not found');
  if (w.payment_token && w.generic_secret_enc) return w;
  const [u] = await sql<PaymentSettingsRow[]>`
    UPDATE workspaces SET payment_token = coalesce(payment_token, ${randomToken(18)}), generic_secret_enc = coalesce(generic_secret_enc, ${encrypt(randomToken(24))})
    WHERE id = ${workspaceId} RETURNING ${paymentCols()}`;
  return u!;
}

export async function paymentSettings() {
  const w = await ensurePaymentSecrets(requireWs());
  const base = `${config.publicUrl}/webhooks/payments/${w.payment_token}`;
  return {
    urls: {
      stripe: `${base}/stripe`, lemonsqueezy: `${base}/lemonsqueezy`, gumroad: `${base}/gumroad`,
      whop: `${base}/whop`, polar: `${base}/polar`, generic: `${base}/generic`,
    },
    has_stripe_secret: !!w.stripe_secret_enc,
    has_lemonsqueezy_secret: !!w.lemonsqueezy_secret_enc,
    has_whop_secret: !!w.whop_secret_enc,
    has_polar_secret: !!w.polar_secret_enc,
    generic_secret: decrypt(w.generic_secret_enc!),
  };
}

export async function savePaymentSettings(raw: {
  stripe_secret?: string | null;
  lemonsqueezy_secret?: string | null;
  whop_secret?: string | null;
  polar_secret?: string | null;
  rotate_url?: boolean;
}) {
  const ws = requireWs();
  await ensurePaymentSecrets(ws);
  if (raw.stripe_secret !== undefined) {
    const v = raw.stripe_secret ? String(raw.stripe_secret).trim() : null;
    if (v && !/^whsec_[A-Za-z0-9+/=_-]{10,200}$/.test(v)) throw new HttpError(400, 'A Stripe signing secret starts with whsec_ (Stripe > Developers > Webhooks > your endpoint > Signing secret)');
    await sql`UPDATE workspaces SET stripe_secret_enc = ${v ? encrypt(v) : null} WHERE id = ${ws}`;
  }
  if (raw.lemonsqueezy_secret !== undefined) {
    const v = raw.lemonsqueezy_secret ? String(raw.lemonsqueezy_secret).trim() : null;
    if (v && (v.length < 6 || v.length > 200)) throw new HttpError(400, 'The Lemon Squeezy signing secret should be 6 to 200 characters');
    await sql`UPDATE workspaces SET lemonsqueezy_secret_enc = ${v ? encrypt(v) : null} WHERE id = ${ws}`;
  }
  if (raw.whop_secret !== undefined) {
    const v = raw.whop_secret ? String(raw.whop_secret).trim() : null;
    if (v && !/^[A-Za-z0-9+/=_-]{8,300}$/.test(v)) throw new HttpError(400, 'Paste the Whop webhook secret as shown in Whop (it usually starts with ws_)');
    await sql`UPDATE workspaces SET whop_secret_enc = ${v ? encrypt(v) : null} WHERE id = ${ws}`;
  }
  if (raw.polar_secret !== undefined) {
    const v = raw.polar_secret ? String(raw.polar_secret).trim() : null;
    if (v && !/^[A-Za-z0-9+/=_-]{8,300}$/.test(v)) throw new HttpError(400, 'Paste the Polar webhook secret as shown in Polar (it starts with whsec_ or polar_whs_)');
    await sql`UPDATE workspaces SET polar_secret_enc = ${v ? encrypt(v) : null} WHERE id = ${ws}`;
  }
  if (raw.rotate_url) await sql`UPDATE workspaces SET payment_token = ${randomToken(18)}, generic_secret_enc = ${encrypt(randomToken(24))} WHERE id = ${ws}`;
  return paymentSettings();
}

// ---------------------------------------------------------------- incoming payment webhooks

const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
function minorToMajor(amount: unknown, currency: unknown): number | null {
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  return ZERO_DECIMAL.has(String(currency ?? '').toLowerCase()) ? n : n / 100;
}

export function verifyStripeSignature(header: string, raw: Buffer, secret: string, toleranceSec = 300, now = Date.now()): boolean {
  const parts: Record<string, string> = {};
  const v1: string[] = [];
  for (const kv of String(header ?? '').split(',')) {
    const [k, v] = kv.split('=');
    if (!k || !v) continue;
    if (k.trim() === 'v1') v1.push(v.trim());
    else parts[k.trim()] = v.trim();
  }
  const t = Number(parts.t);
  if (!t || !v1.length || Math.abs(now / 1000 - t) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
  return v1.some((s) => safeEqual(s, expected));
}

/**
 * Standard Webhooks (used by Whop and Polar): HMAC-SHA256 over "id.timestamp.body", base64,
 * header "webhook-signature: v1,<sig> [v1,<sig2>]". The key is the base64 part after "whsec_" by the spec;
 * Whop and older Polar secrets use the secret string's own bytes, so each form is tried.
 */
export function verifyStandardWebhook(headers: Record<string, any>, raw: Buffer, secret: string, toleranceSec = 300, now = Date.now()): boolean {
  const id = String(headers['webhook-id'] ?? '');
  const ts = String(headers['webhook-timestamp'] ?? '');
  const header = String(headers['webhook-signature'] ?? '');
  if (!id || !/^\d{1,12}$/.test(ts) || !header || !secret) return false;
  if (Math.abs(now / 1000 - Number(ts)) > toleranceSec) return false;
  const keys: Buffer[] = [Buffer.from(secret, 'utf8')];
  const m = /^(whsec_|ws_|polar_whs_)(.+)$/.exec(secret);
  if (m) {
    const rest = m[2]!;
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(rest)) {
      const dec = Buffer.from(rest, 'base64');
      if (dec.length >= 16) keys.push(dec);
    }
    keys.push(Buffer.from(rest, 'utf8'));
  }
  const sigs = header.split(' ').map((p) => p.split(',')).filter((p) => p[0] === 'v1' && p[1]).map((p) => p[1]!);
  if (!sigs.length) return false;
  for (const key of keys) {
    const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.`).update(raw).digest('base64');
    if (sigs.some((s2) => safeEqual(s2, expected))) return true;
  }
  return false;
}

function majorAmount(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return majorAmount((v as any).amount);
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function hmacHex(secret: string, raw: Buffer) {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

export class PaymentAuthError extends HttpError {
  constructor(msg = 'Bad signature') {
    super(401, msg);
  }
}

/** Turn one provider's webhook into a PaymentEvent, after checking its signature. */
export function parsePaymentWebhook(provider: string, w: PaymentSettingsRow, headers: Record<string, any>, raw: Buffer, body: any): PaymentEvent {
  switch (provider) {
    case 'stripe': {
      if (!w.stripe_secret_enc) throw new HttpError(400, 'Add the Stripe signing secret in igauto (Sales > Payment setup) first');
      if (!verifyStripeSignature(String(headers['stripe-signature'] ?? ''), raw, decrypt(w.stripe_secret_enc))) throw new PaymentAuthError();
      const type = String(body?.type ?? '');
      const o = body?.data?.object ?? {};
      if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') {
        if (type === 'checkout.session.completed' && !['paid', 'no_payment_required'].includes(String(o.payment_status))) return { kind: 'ignore', raw: o };
        return {
          kind: 'paid', ref: o.client_reference_id ?? o.metadata?.igauto_ref ?? null, email: o.customer_details?.email ?? o.customer_email ?? null,
          amount: minorToMajor(o.amount_total, o.currency), currency: o.currency ?? null, providerOrderId: o.id ?? null,
          raw: { id: o.id, payment_intent: o.payment_intent ?? null, payment_link: o.payment_link ?? null, mode: o.mode ?? null, livemode: o.livemode ?? null },
        };
      }
      if (type === 'charge.refunded') return { kind: 'refunded', paymentRef: o.payment_intent ?? null, raw: { id: o.id } };
      return { kind: 'ignore', raw: { type } };
    }
    case 'lemonsqueezy': {
      if (!w.lemonsqueezy_secret_enc) throw new HttpError(400, 'Add the Lemon Squeezy signing secret in igauto (Sales > Payment setup) first');
      if (!safeEqual(String(headers['x-signature'] ?? ''), hmacHex(decrypt(w.lemonsqueezy_secret_enc), raw))) throw new PaymentAuthError();
      const event = String(body?.meta?.event_name ?? '');
      const a = body?.data?.attributes ?? {};
      if (event === 'order_created') {
        if (a.status && a.status !== 'paid') return { kind: 'ignore', raw: { event, status: a.status } };
        return {
          kind: 'paid', ref: body?.meta?.custom_data?.igauto_ref ?? null, email: a.user_email ?? null,
          amount: minorToMajor(a.total, a.currency), currency: a.currency ?? null, providerOrderId: String(body?.data?.id ?? '') || null,
          raw: { id: body?.data?.id, identifier: a.identifier ?? null, test_mode: a.test_mode ?? null },
        };
      }
      if (event === 'order_refunded') return { kind: 'refunded', providerOrderId: String(body?.data?.id ?? '') || null, raw: { event } };
      return { kind: 'ignore', raw: { event } };
    }
    case 'gumroad': {
      // Gumroad's Ping is not signed; the secret part of the URL is what protects it.
      const b = body ?? {};
      const urlParams = typeof b.url_params === 'object' && b.url_params ? b.url_params : {};
      const ref = b['url_params[igauto_ref]'] ?? urlParams.igauto_ref ?? b.igauto_ref ?? null;
      if (String(b.refunded) === 'true') return { kind: 'refunded', providerOrderId: b.sale_id ?? null, raw: { sale_id: b.sale_id } };
      if (!b.sale_id) return { kind: 'ignore', raw: {} };
      return {
        kind: 'paid', ref, email: b.email ?? b.purchaser_email ?? null, amount: minorToMajor(b.price, b.currency), currency: b.currency ?? null,
        providerOrderId: String(b.sale_id), raw: { sale_id: b.sale_id, product_id: b.product_id ?? null, test: b.test ?? null },
      };
    }
    case 'whop': {
      if (!w.whop_secret_enc) throw new HttpError(400, 'Add the Whop webhook secret in igauto (Sales > Payment setup) first');
      if (!verifyStandardWebhook(headers, raw, decrypt(w.whop_secret_enc))) throw new PaymentAuthError();
      const type = String(body?.type ?? body?.action ?? '');
      const d = body?.data ?? {};
      if (type === 'payment.succeeded') {
        const reason = String(d.billing_reason ?? '');
        if (/cycle|renew/i.test(reason)) return { kind: 'ignore', raw: { type, billing_reason: reason } };
        const currency = d.currency ?? d.total?.currency ?? null;
        return {
          kind: 'paid', ref: d.metadata?.igauto_ref ?? null,
          email: d.customer_email ?? d.user?.email ?? d.member?.email ?? d.email ?? null,
          amount: majorAmount(d.total ?? d.final_amount ?? d.usd_total ?? d.subtotal), currency,
          providerOrderId: d.id ? String(d.id) : null,
          raw: { id: d.id ?? null, product_id: d.product_id ?? d.product?.id ?? null, plan_id: d.variant_id ?? d.plan?.id ?? null },
        };
      }
      if (type === 'payment.refunded' || type === 'refund.created' || type === 'refund.updated') {
        if (d.status && !['succeeded', 'refunded', 'paid'].includes(String(d.status))) return { kind: 'ignore', raw: { type, status: d.status } };
        const paymentId = type === 'payment.refunded' ? d.id : (d.payment_id ?? d.payment?.id);
        return { kind: 'refunded', providerOrderId: paymentId ? String(paymentId) : null, raw: { type } };
      }
      return { kind: 'ignore', raw: { type } };
    }
    case 'polar': {
      if (!w.polar_secret_enc) throw new HttpError(400, 'Add the Polar webhook secret in igauto (Sales > Payment setup) first');
      if (!verifyStandardWebhook(headers, raw, decrypt(w.polar_secret_enc))) throw new PaymentAuthError();
      const type = String(body?.type ?? '');
      const d = body?.data ?? {};
      if (type === 'order.paid') {
        const reason = String(d.billing_reason ?? 'purchase');
        if (!['purchase', 'subscription_create'].includes(reason)) return { kind: 'ignore', raw: { type, billing_reason: reason } };
        return {
          kind: 'paid', ref: d.metadata?.reference_id ?? d.metadata?.igauto_ref ?? null,
          email: d.customer?.email ?? d.customer_email ?? null,
          amount: minorToMajor(d.total_amount ?? d.amount, d.currency), currency: d.currency ?? null,
          providerOrderId: d.id ? String(d.id) : null,
          raw: { id: d.id ?? null, checkout_id: d.checkout_id ?? null, product_id: d.product_id ?? null },
        };
      }
      if (type === 'order.refunded') {
        if (d.status && d.status !== 'refunded') return { kind: 'ignore', raw: { type, status: d.status } };
        return { kind: 'refunded', providerOrderId: d.id ? String(d.id) : null, raw: { type } };
      }
      return { kind: 'ignore', raw: { type } };
    }
    case 'generic': {
      const secret = decrypt(w.generic_secret_enc!);
      const sig = String(headers['x-igauto-signature'] ?? '').replace(/^sha256=/, '');
      if (!sig || !safeEqual(sig, hmacHex(secret, raw))) throw new PaymentAuthError('Bad signature: send X-Igauto-Signature: sha256=<HMAC-SHA256 of the body with your generic secret>');
      const b = body ?? {};
      const kind = b.event === 'refunded' || b.status === 'refunded' ? 'refunded' : b.event === 'paid' || b.status === 'paid' || b.paid === true ? 'paid' : 'ignore';
      const amount = b.amount === undefined || b.amount === null ? null : Number(b.amount);
      return {
        kind, ref: b.ref ?? b.igauto_ref ?? null, email: b.email ?? null, amount: Number.isFinite(amount as number) ? amount : null,
        currency: b.currency ?? null, providerOrderId: b.order_id ? String(b.order_id).slice(0, 200) : null, raw: { order_id: b.order_id ?? null },
      };
    }
    default:
      throw new HttpError(404, 'Unknown payment provider');
  }
}

export async function handlePaymentWebhook(token: string, provider: string, headers: Record<string, any>, raw: Buffer, body: any) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new HttpError(404, 'Not found');
  const [w] = await sql<PaymentSettingsRow[]>`SELECT ${paymentCols()} FROM workspaces WHERE payment_token = ${token}`;
  if (!w || !safeEqual(w.payment_token!, token)) throw new HttpError(404, 'Not found');
  const ev = parsePaymentWebhook(provider, w, headers, raw, body);
  const result = await applyPayment(w.id, provider, ev);
  return { ok: true, result };
}

// ---------------------------------------------------------------- one-click sales automation

export async function createSalesAutomation(productId: string, raw: unknown) {
  const product = await getProduct(productId);
  const i = z
    .object({
      account_id: z.string().uuid().nullable().optional(),
      keyword: z.string().trim().min(1).max(60),
      ask_email: z.boolean().default(true),
      trigger: z.enum(['dm_keyword', 'comment']).default('dm_keyword'),
    })
    .parse(raw);
  if (i.account_id) await getAccount(i.account_id);
  const nodes: any[] = [{ id: 'start', type: 'start', position: { x: 40, y: 140 }, data: {} }];
  const edges: any[] = [];
  let prev = 'start';
  let x = 300;
  if (i.trigger === 'comment') {
    nodes.push({ id: 'm0', type: 'message', position: { x, y: 100 }, data: { text: `Hey {{first_name}}! Want the link for ${product.name}? Tap below 👇`, buttons: [{ id: 'b1', title: 'Send it', type: 'postback' }] } });
    edges.push({ source: prev, sourceHandle: 'next', target: 'm0' });
    prev = 'm0';
    x += 280;
  }
  if (i.ask_email) {
    nodes.push({ id: 'ask', type: 'input', position: { x, y: 100 }, data: { text: 'Great choice! What email should the receipt go to? 📩', field_key: 'email', validation: 'email', invalid_text: 'That email does not look right, please type it again.' } });
    edges.push({ source: prev, sourceHandle: prev === 'm0' ? 'btn:b1' : 'next', target: 'ask' });
    prev = 'ask';
    x += 280;
  }
  nodes.push({ id: 'buy', type: 'checkout', position: { x, y: 100 }, data: { product_id: product.id, text: '', button_title: 'Buy now' } });
  edges.push({ source: prev, sourceHandle: prev === 'm0' ? 'btn:b1' : 'next', target: 'buy' });
  const flow = await createFlow({ name: `Sell: ${product.name}`, description: `Created from the product "${product.name}"`, account_id: i.account_id ?? null, graph: { nodes, edges } });
  const automation = await createAutomation({
    name: `Sell ${product.name} (${i.trigger === 'comment' ? 'comment' : 'DM'} "${i.keyword}")`,
    trigger_type: i.trigger,
    account_id: i.account_id ?? null,
    flow_id: flow.id,
    active: false,
    config: { keywords: [i.keyword], match: 'contains', ...(i.trigger === 'comment' ? { media_mode: 'any', dm_enabled: true } : {}) },
  });
  return { flow, automation };
}
