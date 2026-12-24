import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Search, Users2, Tag } from 'lucide-react';
import { api, qs, timeAgo } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Avatar, Badge, Empty, Loading, Modal, PageHeader, useToast } from '../components/ui';

const PAGE = 50;

export function ContactsPage() {
  const { accountId } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [inWindow, setInWindow] = useState(false);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkTag, setBulkTag] = useState('');
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<any[]>('/tags') });
  const q = useQuery({
    queryKey: ['contacts', accountId, search, tag, inWindow, page],
    queryFn: () => api.get(`/contacts${qs({ account_id: accountId, search, tag, in_window: inWindow || undefined, limit: PAGE, offset: page * PAGE })}`),
  });
  const bulk = useMutation({
    mutationFn: async (mode: 'add' | 'remove') => {
      for (const id of selected) await api.patch(`/contacts/${id}`, mode === 'add' ? { add_tags: [bulkTag] } : { remove_tags: [bulkTag] });
    },
    onSuccess: () => {
      toast.ok(`Updated ${selected.length} contacts`);
      setSelected([]);
      setBulkOpen(false);
      qc.invalidateQueries({ queryKey: ['contacts'] });
      qc.invalidateQueries({ queryKey: ['tags'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const exportCsv = async () => {
    const all: any[] = [];
    for (let off = 0; ; off += 500) {
      const r = await api.get(`/contacts${qs({ account_id: accountId, search, tag, in_window: inWindow || undefined, limit: 500, offset: off })}`);
      all.push(...r.items);
      if (r.items.length < 500) break;
    }
    const cols = ['username', 'name', 'igsid', 'account_username', 'is_follower', 'subscribed', 'last_inbound_at', 'created_at'];
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = all.map((c) => [...cols.map((k) => esc(c[k])), esc(c.tags.map((t: any) => t.name).join('|')), esc(JSON.stringify(c.custom_fields))].join(','));
    const blob = new Blob([[...cols, 'tags', 'custom_fields'].join(',') + '\n' + rows.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'igauto-contacts.csv';
    a.click();
  };

  const items: any[] = q.data?.items ?? [];
  const total: number = q.data?.total ?? 0;
  return (
    <div>
      <PageHeader
        title="Contacts"
        subtitle="Everyone who messaged, commented or mentioned your accounts."
        actions={<button className="btn-outline" onClick={exportCsv}><Download size={14} /> Export CSV</button>}
      />
      <div className="flex flex-wrap gap-2 mb-4 items-center">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-2.5 text-muted" />
          <input className="input pl-8 w-60" placeholder="Search username or name" value={search} onChange={(e) => { setSearch(e.target.value); setPage(0); }} />
        </div>
        <select className="input w-44" value={tag} onChange={(e) => { setTag(e.target.value); setPage(0); }} aria-label="Filter by tag">
          <option value="">All tags</option>
          {(tags.data ?? []).map((t) => <option key={t.id} value={t.name}>{t.name} ({t.contacts})</option>)}
        </select>
        <label className="text-sm flex items-center gap-1.5"><input type="checkbox" checked={inWindow} onChange={(e) => { setInWindow(e.target.checked); setPage(0); }} /> Can message now</label>
        {selected.length > 0 && (
          <button className="btn-primary btn-sm ml-auto" onClick={() => setBulkOpen(true)}><Tag size={13} /> Tag {selected.length} selected</button>
        )}
      </div>
      {q.isLoading ? <Loading /> : items.length === 0 ? (
        <Empty icon={<Users2 size={18} />} title="No contacts found" />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr>
                <th className="th w-8"><input type="checkbox" aria-label="Select all" checked={selected.length === items.length} onChange={(e) => setSelected(e.target.checked ? items.map((c) => c.id) : [])} /></th>
                <th className="th">Person</th>
                <th className="th">Tags</th>
                <th className="th">Follows</th>
                <th className="th">Last message</th>
                <th className="th">Source</th>
              </tr>
            </thead>
            <tbody>
              {items.map((c) => {
                const inW = c.last_inbound_at && Date.now() - new Date(c.last_inbound_at).getTime() < 86400_000;
                return (
                  <tr key={c.id} className="hover:bg-paper/60">
                    <td className="td"><input type="checkbox" aria-label="Select" checked={selected.includes(c.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id))} /></td>
                    <td className="td">
                      <Link to={`/inbox/${c.id}`} className="flex items-center gap-2.5">
                        <Avatar src={c.profile_pic} name={c.username ?? c.name} size={30} />
                        <div>
                          <div className="font-medium">{c.username ? `@${c.username}` : c.name ?? 'Instagram user'}</div>
                          <div className="text-xs text-muted">{c.name} {!accountId && `· @${c.account_username}`}</div>
                        </div>
                      </Link>
                    </td>
                    <td className="td"><div className="flex flex-wrap gap-1">{c.tags.map((t: any) => <span key={t.id} className="chip text-white" style={{ background: t.color }}>{t.name}</span>)}</div></td>
                    <td className="td">{c.is_follower == null ? '—' : c.is_follower ? <Badge tone="green">yes</Badge> : <Badge>no</Badge>}</td>
                    <td className="td text-xs">{timeAgo(c.last_inbound_at)} {inW && <Badge tone="green">open</Badge>}</td>
                    <td className="td text-xs text-muted">{c.first_source ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="flex justify-between items-center px-4 py-3 text-sm">
            <span className="text-muted">{total.toLocaleString()} contacts</span>
            <div className="flex gap-2">
              <button className="btn-outline btn-sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
              <button className="btn-outline btn-sm" disabled={(page + 1) * PAGE >= total} onClick={() => setPage(page + 1)}>Next</button>
            </div>
          </div>
        </div>
      )}
      <Modal open={bulkOpen} onClose={() => setBulkOpen(false)} title={`Tag ${selected.length} contacts`} footer={<>
        <button className="btn-outline" disabled={!bulkTag || bulk.isPending} onClick={() => bulk.mutate('remove')}>Remove tag</button>
        <button className="btn-primary" disabled={!bulkTag || bulk.isPending} onClick={() => bulk.mutate('add')}>Add tag</button>
      </>}>
        <input className="input" list="bulk-tags" placeholder="Tag name" value={bulkTag} onChange={(e) => setBulkTag(e.target.value)} />
        <datalist id="bulk-tags">{(tags.data ?? []).map((t) => <option key={t.id} value={t.name} />)}</datalist>
      </Modal>
    </div>
  );
}
