import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Megaphone, Plus, Send, XCircle, Trash2 } from 'lucide-react';
import { api, qs, fmtDate } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, Empty, Field, Loading, Modal, PageHeader, TagInput, statusTone, useToast } from '../components/ui';
import { MessageEditor, MessageData, cleanMessage } from '../components/MessageEditor';

export function BroadcastsPage() {
  const { accountId, accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const list = useQuery({ queryKey: ['broadcasts', accountId], queryFn: () => api.get<any[]>(`/broadcasts${qs({ account_id: accountId })}`), refetchInterval: 5000 });
  const act = useMutation({
    mutationFn: ({ id, a }: { id: string; a: 'send' | 'cancel' | 'delete' }) => (a === 'delete' ? api.del(`/broadcasts/${id}`) : api.post(`/broadcasts/${id}/${a}`)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['broadcasts'] }),
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div>
      <PageHeader
        title="Broadcasts"
        subtitle="Send a message or flow to a group of contacts. Instagram only allows this to people who messaged you in the last 24 hours, so only they receive it."
        actions={<button className="btn-accent" onClick={() => setOpen(true)} disabled={!accounts.length}><Plus size={15} /> New broadcast</button>}
      />
      {list.isLoading ? <Loading /> : !list.data?.length ? (
        <Empty icon={<Megaphone size={18} />} title="No broadcasts yet">Good for following up with everyone who commented on today's reel, or a flash offer to recent chats.</Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Broadcast</th><th className="th">Status</th><th className="th">Audience</th><th className="th">Results</th><th className="th">When</th><th className="th" /></tr></thead>
            <tbody>
              {list.data.map((b) => (
                <tr key={b.id}>
                  <td className="td"><div className="font-medium">{b.name}</div><div className="text-xs text-muted">@{b.account_username} · {b.flow_name ? `flow: ${b.flow_name}` : 'message'}</div></td>
                  <td className="td"><Badge tone={statusTone(b.status)}>{b.status}</Badge></td>
                  <td className="td text-xs">{[...(b.segment.tags_any ?? []).map((t: string) => `#${t}`), ...(b.segment.exclude_tags ?? []).map((t: string) => `not #${t}`)].join(' ') || 'Everyone'}</td>
                  <td className="td text-xs tabular-nums">{b.sent_count} sent · {b.skipped_count} outside window · {b.failed_count} failed</td>
                  <td className="td text-xs">{fmtDate(b.finished_at ?? b.scheduled_at ?? b.created_at)}</td>
                  <td className="td text-right whitespace-nowrap">
                    {['draft', 'scheduled', 'failed'].includes(b.status) && <button className="btn-outline btn-sm" onClick={() => confirm('Send this broadcast now?') && act.mutate({ id: b.id, a: 'send' })}><Send size={13} /> Send</button>}
                    {['scheduled', 'sending'].includes(b.status) && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: b.id, a: 'cancel' })} title="Cancel"><XCircle size={14} /></button>}
                    {b.status !== 'sending' && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Delete?') && act.mutate({ id: b.id, a: 'delete' })} title="Delete"><Trash2 size={14} /></button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && <BroadcastEditor onClose={() => setOpen(false)} />}
    </div>
  );
}

function BroadcastEditor({ onClose }: { onClose: () => void }) {
  const { accountId, accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const [acc, setAcc] = useState(accountId || accounts[0]?.id || '');
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'message' | 'flow'>('message');
  const [flowId, setFlowId] = useState('');
  const [message, setMessage] = useState<MessageData>({ text: '' });
  const [tagsAny, setTagsAny] = useState<string[]>([]);
  const [exclude, setExclude] = useState<string[]>([]);
  const [when, setWhen] = useState<'now' | 'later' | 'draft'>('now');
  const [at, setAt] = useState('');
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<any[]>('/tags') });
  const flows = useQuery({ queryKey: ['flows'], queryFn: () => api.get<any[]>('/flows') });
  const segment = { tags_any: tagsAny.length ? tagsAny : undefined, exclude_tags: exclude.length ? exclude : undefined };
  const [preview, setPreview] = useState<{ total: number; reachable: number } | null>(null);
  useEffect(() => {
    if (!acc) return;
    const t = setTimeout(() => api.post('/broadcasts/preview', { account_id: acc, segment }).then(setPreview).catch(() => setPreview(null)), 250);
    return () => clearTimeout(t);
  }, [acc, tagsAny.join(), exclude.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const create = useMutation({
    mutationFn: () =>
      api.post('/broadcasts', {
        account_id: acc,
        name: name || 'Broadcast',
        flow_id: mode === 'flow' ? flowId : null,
        message: mode === 'message' ? cleanMessage(message) : null,
        segment,
        scheduled_at: when === 'later' && at ? new Date(at).toISOString() : null,
        send_now: when === 'now',
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['broadcasts'] });
      toast.ok(when === 'now' ? 'Sending…' : when === 'later' ? 'Scheduled' : 'Saved as draft');
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const tagNames = (tags.data ?? []).map((t) => t.name);
  return (
    <Modal open wide onClose={onClose} title="New broadcast" footer={<>
      <button className="btn-outline" onClick={onClose}>Cancel</button>
      <button className="btn-accent" disabled={create.isPending || !acc || (when === 'later' && !at)} onClick={() => create.mutate()}>{when === 'now' ? `Send to ${preview?.reachable ?? 0}` : when === 'later' ? 'Schedule' : 'Save draft'}</button>
    </>}>
      <div className="grid sm:grid-cols-2 gap-x-4">
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Weekend offer" /></Field>
        <Field label="Account">
          <select className="input" value={acc} onChange={(e) => setAcc(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        </Field>
        <Field label="Contacts with any of these tags (empty = everyone)"><TagInput value={tagsAny} onChange={setTagsAny} suggestions={tagNames} placeholder="lead" /></Field>
        <Field label="Exclude contacts with tags"><TagInput value={exclude} onChange={setExclude} suggestions={tagNames} placeholder="customer" /></Field>
      </div>
      {preview && (
        <div className="text-sm mb-4 p-3 rounded-lg bg-paper">
          <b>{preview.reachable}</b> of {preview.total} matching contacts can receive it now. The rest have not messaged you in the last 24 hours, so Instagram does not allow it.
        </div>
      )}
      <div className="flex gap-2 mb-3">
        <button className={mode === 'message' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setMode('message')}>Message</button>
        <button className={mode === 'flow' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setMode('flow')}>Flow</button>
      </div>
      {mode === 'message' ? <div className="border border-line rounded-lg p-4 mb-4"><MessageEditor value={message} onChange={setMessage} /></div> : (
        <Field label="Flow">
          <select className="input" value={flowId} onChange={(e) => setFlowId(e.target.value)}>
            <option value="">Choose…</option>
            {(flows.data ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </Field>
      )}
      <div className="flex gap-4 text-sm items-center flex-wrap">
        <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Send now</label>
        <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Schedule</label>
        <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'draft'} onChange={() => setWhen('draft')} /> Save as draft</label>
        {when === 'later' && <input type="datetime-local" className="input w-56" value={at} onChange={(e) => setAt(e.target.value)} aria-label="Send at" />}
      </div>
      {when === 'later' && <p className="text-[11px] text-muted mt-2">Who can receive it is checked at send time.</p>}
    </Modal>
  );
}
