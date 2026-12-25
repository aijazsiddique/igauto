import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Pencil, Trash2, ShoppingBag, Zap } from 'lucide-react';
import { api, fmtDate, qs, timeAgo } from '../lib/api';
import { useAccounts } from '../lib/account';
import { useWorkspace } from '../lib/workspace';
import { Badge, CopyField, Empty, Field, Loading, Modal, PageHeader, Tabs, Toggle, useToast } from '../components/ui';

const TABS = [
  { id: 'products', label: 'Products' },
  { id: 'orders', label: 'Orders' },
  { id: 'setup', label: 'Payment setup' },
];

export function SalesPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') ?? 'products';
  const { data: sum } = useQuery({ queryKey: ['sales-summary'], queryFn: () => api.get<any>('/orders/summary?days=30'), refetchInterval: 30_000 });
  return (
    <div>
      <PageHeader
        title="Sales"
        subtitle="Sell PDFs and other digital products in DMs: a flow sends each person their own checkout link, your payment provider tells igauto when they paid, and the buyer is tagged and gets the download."
      />
      {sum && (
        <div className="grid grid-cols-3 gap-3 mb-5">
          <Stat label="Paid orders (30 days)" value={sum.paid} />
          <Stat label="Checkout links sent" value={sum.links_sent} />
          <Stat label="Revenue (30 days)" value={`${Number(sum.revenue ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}${sum.currencies?.length ? ' ' + sum.currencies.join('/') : ''}`} />
        </div>
      )}
      <Tabs tabs={TABS} value={tab} onChange={(id) => setParams({ tab: id })} />
      {tab === 'products' && <Products />}
      {tab === 'orders' && <Orders />}
      {tab === 'setup' && <PaymentSetup />}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: any }) {
  return (
    <div className="card p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="text-xl font-semibold mt-1">{value}</div>
    </div>
  );
}

function Products() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['products'], queryFn: () => api.get<any[]>('/products') });
  const [edit, setEdit] = useState<any | null>(null);
  const [auto, setAuto] = useState<any | null>(null);
  const toggle = useMutation({ mutationFn: (p: any) => api.patch(`/products/${p.id}`, { active: !p.active }), onSuccess: () => qc.invalidateQueries({ queryKey: ['products'] }), onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/products/${id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['products'] }); toast.ok('Product deleted'); }, onError: (e: Error) => toast.error(e.message) });
  if (isLoading) return <Loading />;
  return (
    <div>
      <div className="flex justify-end mb-3"><button className="btn-accent" onClick={() => setEdit({})}><Plus size={15} /> Add product</button></div>
      {!data?.length ? (
        <Empty icon={<ShoppingBag size={18} />} title="No products yet">Add a product with its checkout link (Stripe Payment Link, Lemon Squeezy, Gumroad, Whop, Polar or any checkout page) and the download link buyers get.</Empty>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {data.map((p) => (
            <div key={p.id} className="card p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold">{p.name} {p.price_text && <span className="text-muted font-normal">· {p.price_text}</span>}</div>
                  <a className="text-xs text-muted underline break-all" href={p.checkout_url} target="_blank" rel="noreferrer">{p.checkout_url}</a>
                </div>
                <Toggle checked={p.active} onChange={() => toggle.mutate(p)} />
              </div>
              <div className="text-xs text-muted mt-2 space-y-0.5">
                <div>Download: {p.delivery_url ? <a className="underline break-all" href={p.delivery_url} target="_blank" rel="noreferrer">{p.delivery_url}</a> : p.paid_flow_name ? `flow "${p.paid_flow_name}"` : <span className="text-warn">not set</span>}</div>
                <div>Buyer tag: <Badge>{p.buyer_tag}</Badge></div>
                <div>{p.paid_orders} paid of {p.orders} links · {Number(p.revenue).toLocaleString()} revenue</div>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-3">
                <button className="btn-outline btn-sm" onClick={() => setAuto(p)}><Zap size={13} /> Create sales automation</button>
                <button className="btn-outline btn-sm" onClick={() => setEdit(p)}><Pencil size={13} /> Edit</button>
                <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete ${p.name}?`) && del.mutate(p.id)} aria-label="Delete product"><Trash2 size={13} /></button>
              </div>
            </div>
          ))}
        </div>
      )}
      {edit && <ProductEditor product={edit} onClose={() => setEdit(null)} />}
      {auto && <SalesAutomation product={auto} onClose={() => setAuto(null)} />}
    </div>
  );
}

function ProductEditor({ product, onClose }: { product: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: flows } = useQuery({ queryKey: ['flows'], queryFn: () => api.get<any[]>('/flows') });
  const [f, setF] = useState({
    name: product.name ?? '', price_text: product.price_text ?? '', description: product.description ?? '', checkout_url: product.checkout_url ?? '',
    delivery_url: product.delivery_url ?? '', delivery_message: product.delivery_message ?? '', buyer_tag: product.buyer_tag ?? 'buyer', paid_flow_id: product.paid_flow_id ?? '',
  });
  const set = (p: any) => setF((x) => ({ ...x, ...p }));
  const save = useMutation({
    mutationFn: () => {
      const b = { ...f, paid_flow_id: f.paid_flow_id || null };
      return product.id ? api.patch(`/products/${product.id}`, b) : api.post('/products', b);
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['products'] }); toast.ok('Product saved'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title={product.id ? 'Edit product' : 'Add product'} footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={save.isPending} onClick={() => save.mutate()}>Save</button></>}>
      <div className="grid grid-cols-[1fr_120px] gap-3">
        <Field label="Name"><input className="input" maxLength={120} value={f.name} onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field label="Price shown"><input className="input" maxLength={40} placeholder="$9" value={f.price_text} onChange={(e) => set({ price_text: e.target.value })} /></Field>
      </div>
      <Field label="Checkout link" hint="Your Stripe Payment Link, Lemon Squeezy checkout, Gumroad product page, Whop or Polar checkout link, or any https checkout page. igauto adds a personal reference to it for each person.">
        <input className="input font-mono text-xs" placeholder="https://buy.stripe.com/…" value={f.checkout_url} onChange={(e) => set({ checkout_url: e.target.value })} />
      </Field>
      <Field label="Download link sent after payment">
        <input className="input font-mono text-xs" placeholder="https://… (PDF, Google Drive, Notion…)" value={f.delivery_url} onChange={(e) => set({ delivery_url: e.target.value })} />
      </Field>
      <Field label="Message sent after payment" hint="Supports {{first_name}}. Sent with a Download button. Only possible within 24 hours of their last message, which is usually the case right after checkout.">
        <textarea className="input" rows={2} maxLength={900} value={f.delivery_message} placeholder={`Thank you for buying ${f.name || 'the planner'}! 🎉 Here is your download:`} onChange={(e) => set({ delivery_message: e.target.value })} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Tag buyers with"><input className="input" maxLength={64} value={f.buyer_tag} onChange={(e) => set({ buyer_tag: e.target.value })} /></Field>
        <Field label="Or start this flow after payment">
          <select className="input" value={f.paid_flow_id} onChange={(e) => set({ paid_flow_id: e.target.value })}>
            <option value="">No flow (send the message)</option>
            {(flows ?? []).map((fl) => <option key={fl.id} value={fl.id}>{fl.name}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Notes (only for you)"><textarea className="input" rows={2} maxLength={2000} value={f.description} onChange={(e) => set({ description: e.target.value })} /></Field>
    </Modal>
  );
}

function SalesAutomation({ product, onClose }: { product: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { accounts } = useAccounts();
  const [keyword, setKeyword] = useState('');
  const [trigger, setTrigger] = useState('dm_keyword');
  const [account, setAccount] = useState('');
  const [askEmail, setAskEmail] = useState(true);
  const [done, setDone] = useState<any | null>(null);
  const go = useMutation({
    mutationFn: () => api.post(`/products/${product.id}/sales-automation`, { keyword, trigger, account_id: account || null, ask_email: askEmail }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['automations'] }); qc.invalidateQueries({ queryKey: ['flows'] }); setDone(r); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title={`Sell ${product.name}`} footer={done ? <button className="btn-accent" onClick={onClose}>Close</button> : <><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={!keyword.trim() || go.isPending} onClick={() => go.mutate()}>Create</button></>}>
      {done ? (
        <div className="text-sm space-y-2">
          <p>Created the flow <Link className="underline" to={`/flows/${done.flow.id}`}>{done.flow.name}</Link> and the automation <b>{done.automation.name}</b>.</p>
          <p className="text-warn">The automation is <b>off</b>. Check the flow, then turn it on in <Link className="underline" to="/automations">Automations</Link>.</p>
        </div>
      ) : (
        <>
          <p className="text-sm text-muted mb-4">Builds a ready flow: {trigger === 'comment' ? 'comment the keyword → DM with a button → ' : 'DM the keyword → '}{askEmail ? 'ask for their email → ' : ''}personal checkout link.</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="When someone"><select className="input" value={trigger} onChange={(e) => setTrigger(e.target.value)}><option value="dm_keyword">sends a DM with</option><option value="comment">comments on a post with</option></select></Field>
            <Field label="Keyword"><input className="input" maxLength={60} placeholder="PLANNER" value={keyword} onChange={(e) => setKeyword(e.target.value)} /></Field>
          </div>
          <Field label="Account">
            <select className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">All accounts</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
            </select>
          </Field>
          <Toggle checked={askEmail} onChange={setAskEmail} label="Ask for their email first (pre-fills checkout and matches the payment)" />
        </>
      )}
    </Modal>
  );
}

const STATUS_TONE: Record<string, string> = { paid: 'green', pending: 'amber', refunded: 'red', cancelled: 'gray' };
const DELIVERY: Record<string, string> = { sent: 'Download sent', outside_window: 'Not sent: outside 24h', failed: 'Failed', skipped: 'Nothing to send' };

function Orders() {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const { data, isLoading } = useQuery({ queryKey: ['orders', status, search], queryFn: () => api.get<any[]>(`/orders${qs({ status, search })}`), refetchInterval: 15000 });
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: string }) => api.post(`/orders/${id}/${action}`),
    onSuccess: (_r, v) => { qc.invalidateQueries({ queryKey: ['orders'] }); qc.invalidateQueries({ queryKey: ['sales-summary'] }); toast.ok(v.action === 'mark-paid' ? 'Marked as paid. Sending the download…' : v.action === 'deliver' ? 'Sent again' : 'Cancelled'); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-3">
        <select className="input w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All orders</option>
          <option value="pending">Link sent, not paid</option>
          <option value="paid">Paid</option>
          <option value="refunded">Refunded</option>
          <option value="cancelled">Cancelled</option>
        </select>
        <input className="input w-60" placeholder="Search email, @username, ref" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {isLoading ? <Loading /> : !data?.length ? <Empty icon={<ShoppingBag size={18} />} title="No orders yet">Orders appear when a flow sends a checkout link or a payment comes in.</Empty> : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-muted border-b border-line"><th className="p-3">Buyer</th><th className="p-3">Product</th><th className="p-3">Status</th><th className="p-3">Amount</th><th className="p-3">Download</th><th className="p-3">When</th><th className="p-3"></th></tr></thead>
            <tbody>
              {data.map((o) => (
                <tr key={o.id} className="border-b border-line last:border-0 align-top">
                  <td className="p-3">
                    {o.contact_id ? <Link className="underline" to={`/inbox/${o.contact_id}`}>@{o.username ?? 'contact'}</Link> : <span className="text-muted">no Instagram match</span>}
                    <div className="text-xs text-muted">{o.email ?? ''}</div>
                  </td>
                  <td className="p-3">{o.product_name ?? <span className="text-muted">unknown</span>}<div className="text-[11px] text-muted font-mono">{o.ref}</div></td>
                  <td className="p-3"><Badge tone={STATUS_TONE[o.status] ?? 'gray'}>{o.status}</Badge>{o.provider && <div className="text-[11px] text-muted mt-0.5">{o.provider}</div>}</td>
                  <td className="p-3">{o.amount != null ? `${o.amount} ${o.currency ?? ''}` : '—'}</td>
                  <td className="p-3 text-xs">{o.delivery_status ? <span title={o.delivery_error ?? ''} className={o.delivery_status === 'sent' ? 'text-ok' : 'text-warn'}>{DELIVERY[o.delivery_status] ?? o.delivery_status}</span> : '—'}{o.delivery_error && <div className="text-muted max-w-[220px]">{o.delivery_error}</div>}</td>
                  <td className="p-3 text-xs text-muted" title={fmtDate(o.paid_at ?? o.created_at)}>{timeAgo(o.paid_at ?? o.created_at)}</td>
                  <td className="p-3 whitespace-nowrap">
                    {o.status === 'pending' && <>
                      <button className="btn-outline btn-sm" onClick={() => confirm('Mark this order as paid? The buyer is tagged and gets the download now.') && act.mutate({ id: o.id, action: 'mark-paid' })}>Mark paid</button>{' '}
                      <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: o.id, action: 'cancel' })}>Cancel</button>
                    </>}
                    {o.status === 'paid' && o.contact_id && o.delivery_status !== 'sent' && <button className="btn-outline btn-sm" onClick={() => act.mutate({ id: o.id, action: 'deliver' })}>Send download</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PaymentSetup() {
  const qc = useQueryClient();
  const toast = useToast();
  const { me, isOwner, isClient } = useWorkspace();
  const { data, isLoading, error } = useQuery({ queryKey: ['payment-settings'], queryFn: () => api.get<any>('/settings/payments'), retry: false });
  const [stripe, setStripe] = useState('');
  const [lemon, setLemon] = useState('');
  const [whop, setWhop] = useState('');
  const [polar, setPolar] = useState('');
  const save = useMutation({
    mutationFn: (b: any) => api.put('/settings/payments', b),
    onSuccess: () => { setStripe(''); setLemon(''); setWhop(''); setPolar(''); qc.invalidateQueries({ queryKey: ['payment-settings'] }); toast.ok('Saved'); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (!me) return <Loading />;
  if (!isOwner && !isClient) return <div className="card p-4 text-sm">Only the owner can see the payment setup.</div>;
  if (isLoading) return <Loading />;
  if (error || !data) return <div className="card p-4 text-sm text-bad">{(error as Error)?.message}</div>;
  return (
    <div className="space-y-5">
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Stripe (Payment Links or Checkout)</h3>
        <ol className="text-sm text-muted list-decimal pl-5 mb-3 space-y-0.5">
          <li>Stripe › Developers › Webhooks › Add endpoint, with this URL:</li>
        </ol>
        <CopyField value={data.urls.stripe} />
        <ol start={2} className="text-sm text-muted list-decimal pl-5 my-3 space-y-0.5">
          <li>Events: <code>checkout.session.completed</code>, <code>checkout.session.async_payment_succeeded</code>, <code>charge.refunded</code>.</li>
          <li>Copy the endpoint's <b>Signing secret</b> (starts with whsec_) here:</li>
        </ol>
        <div className="flex gap-2">
          <input className="input font-mono text-xs" type="password" placeholder={data.has_stripe_secret ? 'Saved. Paste a new one to replace it' : 'whsec_…'} value={stripe} onChange={(e) => setStripe(e.target.value)} />
          <button className="btn-accent" disabled={!stripe.trim() || save.isPending} onClick={() => save.mutate({ stripe_secret: stripe.trim() })}>Save</button>
          {data.has_stripe_secret && <button className="btn-ghost text-bad" onClick={() => confirm('Remove the Stripe secret? Stripe payments will no longer be accepted.') && save.mutate({ stripe_secret: null })}>Remove</button>}
        </div>
      </div>
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Lemon Squeezy</h3>
        <p className="text-sm text-muted mb-2">Settings › Webhooks › add this URL with the events <code>order_created</code> and <code>order_refunded</code>, and choose a signing secret:</p>
        <CopyField value={data.urls.lemonsqueezy} />
        <div className="flex gap-2 mt-3">
          <input className="input font-mono text-xs" type="password" placeholder={data.has_lemonsqueezy_secret ? 'Saved. Paste a new one to replace it' : 'Signing secret'} value={lemon} onChange={(e) => setLemon(e.target.value)} />
          <button className="btn-accent" disabled={!lemon.trim() || save.isPending} onClick={() => save.mutate({ lemonsqueezy_secret: lemon.trim() })}>Save</button>
          {data.has_lemonsqueezy_secret && <button className="btn-ghost text-bad" onClick={() => save.mutate({ lemonsqueezy_secret: null })}>Remove</button>}
        </div>
      </div>
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Whop</h3>
        <ol className="text-sm text-muted list-decimal pl-5 mb-3 space-y-0.5">
          <li>In Whop, open your business’s developer settings › Webhooks and create a webhook with this URL:</li>
        </ol>
        <CopyField value={data.urls.whop} />
        <ol start={2} className="text-sm text-muted list-decimal pl-5 my-3 space-y-0.5">
          <li>Events: <code>payment.succeeded</code> (and refund events if you want refunds marked).</li>
          <li>Copy the webhook secret (usually starts with ws_) here:</li>
        </ol>
        <div className="flex gap-2">
          <input className="input font-mono text-xs" type="password" placeholder={data.has_whop_secret ? 'Saved. Paste a new one to replace it' : 'ws_…'} value={whop} onChange={(e) => setWhop(e.target.value)} />
          <button className="btn-accent" disabled={!whop.trim() || save.isPending} onClick={() => save.mutate({ whop_secret: whop.trim() })}>Save</button>
          {data.has_whop_secret && <button className="btn-ghost text-bad" onClick={() => confirm('Remove the Whop secret? Whop payments will no longer be accepted.') && save.mutate({ whop_secret: null })}>Remove</button>}
        </div>
        <p className="text-xs text-muted mt-2">Whop checkout links can't carry igauto's reference, so igauto matches the payment by email. Keep "Ask for their email first" on in the sales automation, and the buyer should pay with that same email.</p>
      </div>
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Polar</h3>
        <ol className="text-sm text-muted list-decimal pl-5 mb-3 space-y-0.5">
          <li>Polar › Settings › Webhooks › Add endpoint, with this URL (format: Raw):</li>
        </ol>
        <CopyField value={data.urls.polar} />
        <ol start={2} className="text-sm text-muted list-decimal pl-5 my-3 space-y-0.5">
          <li>Events: <code>order.paid</code> and <code>order.refunded</code>.</li>
          <li>Copy the endpoint's secret here:</li>
        </ol>
        <div className="flex gap-2">
          <input className="input font-mono text-xs" type="password" placeholder={data.has_polar_secret ? 'Saved. Paste a new one to replace it' : 'whsec_… or polar_whs_…'} value={polar} onChange={(e) => setPolar(e.target.value)} />
          <button className="btn-accent" disabled={!polar.trim() || save.isPending} onClick={() => save.mutate({ polar_secret: polar.trim() })}>Save</button>
          {data.has_polar_secret && <button className="btn-ghost text-bad" onClick={() => confirm('Remove the Polar secret? Polar payments will no longer be accepted.') && save.mutate({ polar_secret: null })}>Remove</button>}
        </div>
        <p className="text-xs text-muted mt-2">Use a Polar checkout link as the product's checkout link. igauto adds the buyer's reference and email to it.</p>
      </div>
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Gumroad</h3>
        <p className="text-sm text-muted mb-2">Settings › Advanced › Ping: paste this URL. Gumroad does not sign its pings, so keep this URL private.</p>
        <CopyField value={data.urls.gumroad} secret />
      </div>
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Any other provider (Razorpay, PayPal, Paddle… via n8n, Make or Zapier)</h3>
        <p className="text-sm text-muted mb-2">POST JSON to this URL with the header <code>X-Igauto-Signature: sha256=&lt;HMAC-SHA256 of the body with the secret&gt;</code>:</p>
        <CopyField value={data.urls.generic} />
        <div className="mt-2"><span className="label">Secret</span><CopyField value={data.generic_secret} secret /></div>
        <pre className="bg-paper rounded-lg p-3 text-xs mt-3 whitespace-pre-wrap">{`{ "event": "paid", "ref": "ig…  (the igauto_ref from the checkout link, if you have it)",
  "email": "buyer@example.com", "amount": 9, "currency": "USD", "order_id": "your-order-id" }`}</pre>
        <p className="text-xs text-muted mt-2">Use <code>"event": "refunded"</code> with the same order_id for refunds. Without a ref, igauto matches the buyer by the email they gave in DMs.</p>
      </div>
      <div className="card p-5">
        <h3 className="font-semibold mb-1">Reset the webhook URLs</h3>
        <p className="text-sm text-muted mb-3">Makes new secret URLs and a new generic secret. Update them at your payment providers afterwards.</p>
        <button className="btn-outline" onClick={() => confirm('Make new webhook URLs? The old ones stop working.') && save.mutate({ rotate_url: true })}>Make new URLs</button>
      </div>
    </div>
  );
}
