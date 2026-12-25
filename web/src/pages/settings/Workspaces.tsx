import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Plus, Trash2, Pencil, LogIn, UserPlus } from 'lucide-react';
import { api, fmtDate } from '../../lib/api';
import { useWorkspace } from '../../lib/workspace';
import { Badge, Field, Loading, Modal, Toggle, useToast } from '../../components/ui';

export function WorkspacesTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { me, switchTo } = useWorkspace();
  const { data, isLoading } = useQuery({ queryKey: ['workspaces'], queryFn: () => api.get<any[]>('/workspaces') });
  const [edit, setEdit] = useState<any | null>(null);
  const [people, setPeople] = useState<any | null>(null);
  const [del, setDel] = useState<any | null>(null);
  if (isLoading || !data) return <Loading />;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted max-w-2xl">
          Give each client their own workspace: their Instagram accounts, contacts, automations, flows, AI assistant, products and API keys stay separate, and they log in with their own email to see only their workspace.
          The Meta app is shared, so clients connect their accounts through your Meta app.
        </p>
        <button className="btn-accent" onClick={() => setEdit({})}><Plus size={15} /> New workspace</button>
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr><th className="th">Workspace</th><th className="th">Accounts</th><th className="th">Contacts</th><th className="th">Client logins</th><th className="th">Apify</th><th className="th"></th></tr></thead>
          <tbody>
            {data.map((w) => (
              <tr key={w.id}>
                <td className="td">
                  <div className="font-medium flex items-center gap-2"><Building2 size={14} /> {w.name}{w.is_main && <Badge tone="accent">main</Badge>}{me?.workspace.id === w.id && <Badge tone="green">open</Badge>}</div>
                  {w.notes && <div className="text-xs text-muted">{w.notes}</div>}
                  <div className="text-[11px] text-muted">since {fmtDate(w.created_at)}</div>
                </td>
                <td className="td">{w.accounts}</td>
                <td className="td">{w.contacts}</td>
                <td className="td">{w.is_main ? '—' : w.users}</td>
                <td className="td">{w.allow_apify ? <Badge tone="green">allowed</Badge> : <Badge>off</Badge>}</td>
                <td className="td text-right whitespace-nowrap">
                  {me?.workspace.id !== w.id && <button className="btn-outline btn-sm" onClick={() => switchTo(w.id)}><LogIn size={13} /> Open</button>}{' '}
                  {!w.is_main && <button className="btn-ghost btn-sm" onClick={() => setPeople(w)}><UserPlus size={13} /> Logins</button>}
                  <button className="btn-ghost btn-sm" onClick={() => setEdit(w)} aria-label="Edit workspace"><Pencil size={13} /></button>
                  {!w.is_main && <button className="btn-ghost btn-sm text-bad" onClick={() => setDel(w)} aria-label="Delete workspace"><Trash2 size={13} /></button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit && <EditWorkspace w={edit} onClose={() => setEdit(null)} />}
      {people && <Logins w={people} onClose={() => { setPeople(null); qc.invalidateQueries({ queryKey: ['workspaces'] }); }} />}
      {del && <DeleteWorkspace w={del} onClose={() => setDel(null)} onDone={() => { setDel(null); qc.invalidateQueries({ queryKey: ['workspaces'] }); qc.invalidateQueries({ queryKey: ['me'] }); toast.ok('Workspace deleted'); }} />}
    </div>
  );
}

function EditWorkspace({ w, onClose }: { w: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(w.name ?? '');
  const [notes, setNotes] = useState(w.notes ?? '');
  const [apify, setApify] = useState(!!w.allow_apify);
  const save = useMutation({
    mutationFn: () => (w.id ? api.patch(`/workspaces/${w.id}`, { name, notes, allow_apify: apify }) : api.post('/workspaces', { name, notes, allow_apify: apify })),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['workspaces'] }); qc.invalidateQueries({ queryKey: ['me'] }); toast.ok('Saved'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title={w.id ? 'Edit workspace' : 'New workspace'} footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>Save</button></>}>
      <Field label="Name"><input className="input" maxLength={80} placeholder="Client name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Notes (only you see them)"><textarea className="input" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      <Toggle checked={apify} onChange={setApify} label="Can use your Apify account for the competitor tracker (costs your Apify credit)" />
    </Modal>
  );
}

function Logins({ w, onClose }: { w: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({ queryKey: ['ws-users', w.id], queryFn: () => api.get<any[]>(`/workspaces/${w.id}/users`) });
  const [nu, setNu] = useState({ email: '', name: '', password: '' });
  const add = useMutation({
    mutationFn: () => api.post(`/workspaces/${w.id}/users`, nu),
    onSuccess: () => { setNu({ email: '', name: '', password: '' }); qc.invalidateQueries({ queryKey: ['ws-users', w.id] }); toast.ok('Login added. Send the client the address, their email and the password.'); },
    onError: (e: Error) => toast.error(e.message),
  });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/users/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['ws-users', w.id] }), onError: (e: Error) => toast.error(e.message) });
  return (
    <Modal open onClose={onClose} title={`Client logins: ${w.name}`} footer={<button className="btn-primary" onClick={onClose}>Done</button>}>
      <ul className="divide-y divide-line mb-4">
        {(data ?? []).map((u) => (
          <li key={u.id} className="flex items-center gap-2 py-2 text-sm">
            <div className="flex-1"><div>{u.name || u.email}</div><div className="text-xs text-muted">{u.email}</div></div>
            <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Remove ${u.email}? They can no longer log in.`) && del.mutate(u.id)} aria-label="Remove login"><Trash2 size={13} /></button>
          </li>
        ))}
        {!data?.length && <li className="py-2 text-sm text-muted">No logins yet.</li>}
      </ul>
      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
        <div className="text-xs text-muted">A client login sees only this workspace. It can manage accounts, inbox, automations, AI, sales and API keys there, but not your Meta app, Apify, other workspaces or logs.</div>
        <input className="input" placeholder="Email" type="email" value={nu.email} onChange={(e) => setNu({ ...nu, email: e.target.value })} required />
        <input className="input" placeholder="Name" value={nu.name} onChange={(e) => setNu({ ...nu, name: e.target.value })} />
        <input className="input" placeholder="Password (10+ characters)" type="password" autoComplete="new-password" value={nu.password} onChange={(e) => setNu({ ...nu, password: e.target.value })} required minLength={10} />
        <button className="btn-primary" disabled={add.isPending}>Add login</button>
      </form>
    </Modal>
  );
}

function DeleteWorkspace({ w, onClose, onDone }: { w: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [confirmName, setConfirmName] = useState('');
  const go = useMutation({ mutationFn: () => api.del(`/workspaces/${w.id}?confirm_name=${encodeURIComponent(confirmName)}`), onSuccess: onDone, onError: (e: Error) => toast.error(e.message) });
  return (
    <Modal open onClose={onClose} title={`Delete ${w.name}?`} footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-danger" disabled={confirmName !== w.name || go.isPending} onClick={() => go.mutate()}>Delete for good</button></>}>
      <p className="text-sm mb-3">This deletes the workspace and everything in it: {w.accounts} Instagram account(s), {w.contacts} contact(s), their messages, automations, flows, AI assistant, products, orders and client logins. It cannot be undone.</p>
      <Field label={`Type "${w.name}" to confirm`}><input className="input" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} /></Field>
    </Modal>
  );
}
