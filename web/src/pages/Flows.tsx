import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitBranch, Plus, Copy, Trash2 } from 'lucide-react';
import { api, qs, timeAgo } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Empty, Field, Loading, Modal, PageHeader, useToast } from '../components/ui';

const TEMPLATES = [
  { id: 'blank', name: 'Blank flow', desc: 'Start with a single message.' },
  { id: 'lead', name: 'Collect an email', desc: 'Ask for an email, save it to a field and tag the lead.' },
  { id: 'menu', name: 'FAQ menu', desc: 'Quick reply menu with answers to common questions.' },
  { id: 'ai', name: 'AI reply via webhook', desc: 'Send the message to your AI agent or n8n and reply with its answer.' },
];

function templateGraph(id: string) {
  switch (id) {
    case 'lead':
      return {
        nodes: [
          { id: 'start', type: 'start', position: { x: 0, y: 100 }, data: {} },
          { id: 'ask', type: 'input', position: { x: 260, y: 60 }, data: { text: 'Want the free guide? Reply with your email and I will send it 📩', field_key: 'email', validation: 'email', invalid_text: 'Hmm, that does not look like an email. Try again?' } },
          { id: 'tag', type: 'action', position: { x: 620, y: 80 }, data: { actions: [{ type: 'add_tag', tag: 'lead' }, { type: 'notify', value: 'New lead {{username}}: {{field.email}}' }] } },
          { id: 'thanks', type: 'message', position: { x: 920, y: 60 }, data: { text: 'Thanks {{first_name}}! Check your inbox at {{field.email}} 🎉' } },
        ],
        edges: [
          { source: 'start', sourceHandle: 'next', target: 'ask' },
          { source: 'ask', sourceHandle: 'next', target: 'tag' },
          { source: 'tag', sourceHandle: 'next', target: 'thanks' },
        ],
      };
    case 'menu':
      return {
        nodes: [
          { id: 'start', type: 'start', position: { x: 0, y: 160 }, data: {} },
          { id: 'menu', type: 'message', position: { x: 260, y: 120 }, data: { text: 'Hi {{first_name}}! What can I help you with?', quick_replies: [{ id: 'price', title: 'Prices' }, { id: 'ship', title: 'Shipping' }, { id: 'human', title: 'Talk to a person' }] } },
          { id: 'p', type: 'message', position: { x: 660, y: 0 }, data: { text: 'Our plans start at $9/month.' } },
          { id: 's', type: 'message', position: { x: 660, y: 150 }, data: { text: 'We ship worldwide in 3 to 7 days.' } },
          { id: 'h', type: 'action', position: { x: 660, y: 300 }, data: { actions: [{ type: 'pause_automation', minutes: 1440 }, { type: 'add_tag', tag: 'needs-human' }, { type: 'notify', value: '{{username}} wants a person' }] } },
          { id: 'h2', type: 'message', position: { x: 980, y: 300 }, data: { text: 'Got it, a real person will reply here soon 🙌' } },
        ],
        edges: [
          { source: 'start', sourceHandle: 'next', target: 'menu' },
          { source: 'menu', sourceHandle: 'qr:price', target: 'p' },
          { source: 'menu', sourceHandle: 'qr:ship', target: 's' },
          { source: 'menu', sourceHandle: 'qr:human', target: 'h' },
          { source: 'h', sourceHandle: 'next', target: 'h2' },
        ],
      };
    case 'ai':
      return {
        nodes: [
          { id: 'start', type: 'start', position: { x: 0, y: 100 }, data: {} },
          { id: 'ai', type: 'webhook', position: { x: 260, y: 80 }, data: { url: 'https://your-n8n.example.com/webhook/ig-ai', method: 'POST' } },
          { id: 'err', type: 'message', position: { x: 620, y: 180 }, data: { text: 'Thanks for your message! We will reply shortly.' } },
        ],
        edges: [
          { source: 'start', sourceHandle: 'next', target: 'ai' },
          { source: 'ai', sourceHandle: 'error', target: 'err' },
        ],
      };
    default:
      return undefined;
  }
}

export function FlowsPage() {
  const { accountId, accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState('blank');
  const [acct, setAcct] = useState(accountId);
  const { data, isLoading } = useQuery({ queryKey: ['flows', accountId], queryFn: () => api.get<any[]>(`/flows${qs({ account_id: accountId })}`) });
  const create = useMutation({
    mutationFn: () => api.post('/flows', { name: name || TEMPLATES.find((t) => t.id === tpl)!.name, account_id: acct || null, graph: templateGraph(tpl) }),
    onSuccess: (f) => {
      qc.invalidateQueries({ queryKey: ['flows'] });
      nav(`/flows/${f.id}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const dup = useMutation({ mutationFn: (id: string) => api.post(`/flows/${id}/duplicate`), onSuccess: () => qc.invalidateQueries({ queryKey: ['flows'] }) });
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/flows/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['flows'] }),
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div>
      <PageHeader
        title="Flows"
        subtitle="Conversations built on a canvas: messages with buttons, questions, conditions, tags, delays and webhooks."
        actions={<button className="btn-accent" onClick={() => setOpen(true)}><Plus size={15} /> New flow</button>}
      />
      {isLoading ? <Loading /> : !data?.length ? (
        <Empty icon={<GitBranch size={18} />} title="No flows yet">Create a flow, then start it from an automation, a broadcast or the inbox.</Empty>
      ) : (
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {data.map((f) => (
            <div key={f.id} className="card p-4 flex flex-col">
              <Link to={`/flows/${f.id}`} className="font-medium hover:underline">{f.name}</Link>
              <div className="text-xs text-muted mt-0.5">{f.account_id ? `@${accounts.find((a) => a.id === f.account_id)?.username ?? '?'}` : 'All accounts'} · updated {timeAgo(f.updated_at)}</div>
              <div className="flex gap-4 text-xs mt-3 text-muted">
                <span>{f.node_count} steps</span>
                <span>{f.runs} runs</span>
                <span>{f.automations} automations</span>
              </div>
              <div className="flex gap-1 mt-auto pt-3 justify-end">
                <button className="btn-ghost btn-sm" onClick={() => dup.mutate(f.id)} title="Duplicate"><Copy size={14} /></button>
                <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete “${f.name}”? Automations using it stop sending.`) && del.mutate(f.id)} title="Delete"><Trash2 size={14} /></button>
              </div>
            </div>
          ))}
        </div>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="New flow" footer={<button className="btn-accent" onClick={() => create.mutate()} disabled={create.isPending}>Create and open</button>}>
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Reel lead magnet" /></Field>
        <Field label="Account">
          <select className="input" value={acct} onChange={(e) => setAcct(e.target.value)}>
            <option value="">All accounts</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        </Field>
        <div className="label">Start from</div>
        <div className="grid grid-cols-2 gap-2">
          {TEMPLATES.map((t) => (
            <button key={t.id} type="button" onClick={() => setTpl(t.id)} className={`text-left rounded-lg border p-3 ${tpl === t.id ? 'border-accent bg-accent-soft' : 'border-line'}`}>
              <div className="text-sm font-medium">{t.name}</div>
              <div className="text-[11px] text-muted">{t.desc}</div>
            </button>
          ))}
        </div>
      </Modal>
    </div>
  );
}
