import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gift, Plus, Trash2, Shuffle, Download, ExternalLink, Send, Pencil } from 'lucide-react';
import { api, currentWorkspaceId, fmtDate, timeAgo } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, Empty, Field, Loading, Modal, PageHeader, Spinner, TagInput, Toggle, useToast } from '../components/ui';

const DEFAULT_RULES = {
  winners: 1, backups: 2, keyword: '', min_mentions: 0, one_entry_per_person: true, include_replies: false,
  exclude_own_account: true, exclude_usernames: [] as string[], ends_at: null as string | null, must_follow: false, unknown_follow: 'exclude' as 'exclude' | 'include',
};

export function GiveawaysPage() {
  const { data, isLoading } = useQuery({
    queryKey: ['giveaways'],
    queryFn: () => api.get<any[]>('/giveaways'),
    refetchInterval: (q) => ((q.state.data as any[] | undefined)?.some((g) => g.status === 'drawing') ? 2500 : false),
  });
  const [create, setCreate] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div>
      <PageHeader
        title="Giveaways"
        subtitle="Pick winners from a post's comments with your rules. igauto reads every comment through Instagram's official API and draws at random with a secure random number generator."
        actions={<button className="btn-accent" onClick={() => setCreate(true)}><Plus size={15} /> New giveaway</button>}
      />
      {isLoading ? <Loading /> : !data?.length ? (
        <Empty icon={<Gift size={18} />} title="No giveaways yet">Create one, choose the post and the rules, then draw the winners.</Empty>
      ) : (
        <div className="space-y-3">
          {data.map((g) => (
            <button key={g.id} onClick={() => setOpen(g.id)} className="card p-4 w-full text-left hover:border-accent/50">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{g.title}</span>
                <Badge tone={g.status === 'drawn' ? 'green' : g.status === 'failed' ? 'red' : g.status === 'drawing' ? 'amber' : 'gray'}>{g.status === 'drawing' ? 'reading comments…' : g.status}</Badge>
                <span className="text-xs text-muted">@{g.account_username}</span>
              </div>
              <div className="text-xs text-muted mt-1">
                {g.status === 'drawn' ? `${g.comments_read} comments · ${g.eligible_count} eligible · winners: ${(g.winners ?? []).map((w: any) => '@' + w.username).join(', ') || 'none'} · ${timeAgo(g.drawn_at)}` : g.message ?? `Created ${timeAgo(g.created_at)}`}
              </div>
            </button>
          ))}
        </div>
      )}
      {create && <CreateGiveaway onClose={() => setCreate(false)} onCreated={(id) => { setCreate(false); setOpen(id); }} />}
      {open && <GiveawayDetail id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function RulesForm({ rules, set }: { rules: typeof DEFAULT_RULES; set: (p: Partial<typeof DEFAULT_RULES>) => void }) {
  const toLocal = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Winners"><input className="input" type="number" min={1} max={50} value={rules.winners} onChange={(e) => set({ winners: Math.max(1, Number(e.target.value) || 1) })} /></Field>
        <Field label="Backup winners" hint="In case a winner does not answer"><input className="input" type="number" min={0} max={20} value={rules.backups} onChange={(e) => set({ backups: Math.max(0, Number(e.target.value) || 0) })} /></Field>
        <Field label="Comment must contain (optional)"><input className="input" maxLength={100} value={rules.keyword} onChange={(e) => set({ keyword: e.target.value })} /></Field>
        <Field label="Friends tagged (at least)"><input className="input" type="number" min={0} max={10} value={rules.min_mentions} onChange={(e) => set({ min_mentions: Math.max(0, Number(e.target.value) || 0) })} /></Field>
        <Field label="Only comments before (optional)"><input className="input" type="datetime-local" value={toLocal(rules.ends_at)} onChange={(e) => set({ ends_at: e.target.value ? new Date(e.target.value).toISOString() : null })} /></Field>
      </div>
      <Field label="Exclude these usernames"><TagInput value={rules.exclude_usernames} onChange={(v) => set({ exclude_usernames: v })} placeholder="@friend, @teammate" /></Field>
      <div className="space-y-2 mb-3">
        <Toggle checked={rules.one_entry_per_person} onChange={(v) => set({ one_entry_per_person: v })} label="One entry per person (first comment counts)" />
        <Toggle checked={rules.exclude_own_account} onChange={(v) => set({ exclude_own_account: v })} label="Exclude your own account" />
        <Toggle checked={rules.include_replies} onChange={(v) => set({ include_replies: v })} label="Count replies to comments too" />
        <Toggle checked={rules.must_follow} onChange={(v) => set({ must_follow: v })} label="Winners must follow the account" />
      </div>
      {rules.must_follow && (
        <div className="card p-3 bg-amber-50 border-amber-200 text-sm mb-2">
          Instagram only tells igauto whether someone follows you if that person has sent your account a message. For everyone else:
          <select className="input mt-2" value={rules.unknown_follow} onChange={(e) => set({ unknown_follow: e.target.value as any })}>
            <option value="exclude">Skip them (only confirmed followers can win)</option>
            <option value="include">Let them win (check by hand before announcing)</option>
          </select>
        </div>
      )}
    </>
  );
}

function CreateGiveaway({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { accounts, accountId } = useAccounts();
  const toast = useToast();
  const qc = useQueryClient();
  const [account, setAccount] = useState(accountId || accounts[0]?.id || '');
  const [mediaId, setMediaId] = useState('');
  const [title, setTitle] = useState('');
  const [rules, setRules] = useState({ ...DEFAULT_RULES });
  const media = useQuery({ queryKey: ['media', account], queryFn: () => api.get<any>(`/accounts/${account}/media?limit=24`), enabled: !!account });
  const create = useMutation({
    mutationFn: () => api.post('/giveaways', { account_id: account, media_id: mediaId, title: title.trim() || undefined, rules }),
    onSuccess: (g) => { qc.invalidateQueries({ queryKey: ['giveaways'] }); onCreated(g.id); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} wide title="New giveaway" footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={!account || !mediaId || create.isPending} onClick={() => create.mutate()}>Create</button></>}>
      <div className="grid sm:grid-cols-2 gap-3">
        <Field label="Account">
          <select className="input" value={account} onChange={(e) => { setAccount(e.target.value); setMediaId(''); }}>
            {!accounts.length && <option value="">Connect an account first</option>}
            {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        </Field>
        <Field label="Name (optional)"><input className="input" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Planner giveaway" /></Field>
      </div>
      <div className="label">Post</div>
      {media.isLoading ? <Loading /> : media.error ? <p className="text-sm text-bad mb-3">{(media.error as Error).message}</p> : (
        <div className="grid grid-cols-4 sm:grid-cols-6 gap-2 mb-4 max-h-64 overflow-y-auto">
          {(media.data?.data ?? []).map((m: any) => (
            <button key={m.id} type="button" onClick={() => setMediaId(m.id)} title={m.caption ?? ''} className={`relative aspect-square rounded-lg overflow-hidden bg-line ${mediaId === m.id ? 'ring-4 ring-accent' : ''}`}>
              {(m.thumbnail_url || m.media_url) && <img src={m.thumbnail_url || m.media_url} alt="" className="absolute inset-0 w-full h-full object-cover" referrerPolicy="no-referrer" />}
              <span className="absolute bottom-1 left-1 chip bg-black/60 text-white text-[10px]">💬 {m.comments_count ?? 0}</span>
            </button>
          ))}
        </div>
      )}
      <RulesForm rules={rules} set={(p) => setRules((r) => ({ ...r, ...p }))} />
    </Modal>
  );
}

function GiveawayDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: g } = useQuery({ queryKey: ['giveaway', id], queryFn: () => api.get<any>(`/giveaways/${id}`), refetchInterval: (q) => ((q.state.data as any)?.status === 'drawing' ? 2000 : false) });
  const [editRules, setEditRules] = useState(false);
  const [notify, setNotify] = useState(false);
  const refresh = () => { qc.invalidateQueries({ queryKey: ['giveaway', id] }); qc.invalidateQueries({ queryKey: ['giveaways'] }); };
  const draw = useMutation({ mutationFn: () => api.post(`/giveaways/${id}/draw`), onSuccess: refresh, onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: () => api.del(`/giveaways/${id}`), onSuccess: () => { refresh(); onClose(); }, onError: (e: Error) => toast.error(e.message) });
  if (!g) return <Modal open onClose={onClose} title="Giveaway"><Loading /></Modal>;
  const r = { ...DEFAULT_RULES, ...g.rules };
  const ruleText = [
    `${r.winners} winner(s) + ${r.backups} backup(s)`,
    r.keyword ? `comment contains "${r.keyword}"` : null,
    r.min_mentions ? `tags at least ${r.min_mentions} friend(s)` : null,
    r.one_entry_per_person ? 'one entry per person' : 'every comment is an entry',
    r.ends_at ? `before ${fmtDate(r.ends_at)}` : null,
    r.must_follow ? `must follow (${r.unknown_follow === 'exclude' ? 'unknown follow status skipped' : 'unknown follow status allowed'})` : null,
    r.include_replies ? 'replies count' : null,
  ].filter(Boolean).join(' · ');
  return (
    <Modal open onClose={onClose} wide title={g.title} footer={<>
      <button className="btn-ghost text-bad mr-auto" onClick={() => confirm('Delete this giveaway?') && del.mutate()}><Trash2 size={14} /> Delete</button>
      {g.status === 'drawn' && <a className="btn-outline" href={`/api/v1/giveaways/${id}/entries.csv?workspace=${currentWorkspaceId()}`}><Download size={14} /> Entries CSV</a>}
      {g.status === 'drawn' && (g.winners ?? []).length > 0 && <button className="btn-outline" onClick={() => setNotify(true)}><Send size={14} /> Message winners</button>}
      <button className="btn-accent" disabled={g.status === 'drawing' || draw.isPending} onClick={() => (g.status !== 'drawn' || confirm('Draw again? The current winners are replaced.')) && draw.mutate()}>
        {g.status === 'drawing' ? <><Spinner /> Reading comments…</> : <><Shuffle size={14} /> {g.status === 'drawn' ? 'Draw again' : 'Draw winners'}</>}
      </button>
    </>}>
      <div className="text-sm space-y-1 mb-4">
        <div>@{g.account_username} · {g.media_permalink && <a className="underline inline-flex items-center gap-0.5" href={g.media_permalink} target="_blank" rel="noreferrer">open post <ExternalLink size={11} /></a>}</div>
        {g.media_caption && <div className="text-muted line-clamp-2">{g.media_caption}</div>}
        <div className="flex items-start gap-2"><span className="text-muted">Rules: {ruleText}</span>{g.status !== 'drawing' && <button className="btn-ghost btn-sm" onClick={() => setEditRules(true)}><Pencil size={12} /> Edit</button>}</div>
      </div>
      {g.status === 'failed' && <div className="card p-3 text-sm text-bad mb-3">{g.message}</div>}
      {g.status === 'drawn' && (
        <>
          <div className="grid grid-cols-3 gap-3 mb-4">
            <div className="card p-3"><div className="text-xs text-muted">Comments read</div><div className="text-lg font-semibold">{g.comments_read}</div></div>
            <div className="card p-3"><div className="text-xs text-muted">People</div><div className="text-lg font-semibold">{g.entrants_count}</div></div>
            <div className="card p-3"><div className="text-xs text-muted">Eligible entries</div><div className="text-lg font-semibold">{g.eligible_count}</div></div>
          </div>
          {g.message && <div className="card p-3 bg-amber-50 border-amber-200 text-sm mb-3">{g.message}</div>}
          <WinnerList title="Winners" list={g.winners} />
          {(g.backups ?? []).length > 0 && <WinnerList title="Backups" list={g.backups} />}
          <p className="text-[11px] text-muted mt-3 break-all">Drawn {fmtDate(g.drawn_at)}. Proof (SHA-256 of the eligible list): {g.entrants_hash}</p>
          <Entries id={id} />
        </>
      )}
      {editRules && <EditRules g={g} onClose={() => setEditRules(false)} onSaved={refresh} />}
      {notify && <Notify g={g} onClose={() => { setNotify(false); refresh(); }} />}
    </Modal>
  );
}

function WinnerList({ title, list }: { title: string; list: any[] }) {
  return (
    <div className="mb-3">
      <div className="label">{title}</div>
      <div className="space-y-1.5">
        {list.map((w, n) => (
          <div key={w.comment_id} className="flex items-start gap-2 text-sm">
            <span className="chip bg-accent-soft text-accent-2">{n + 1}</span>
            <div className="min-w-0">
              <a className="font-medium underline" href={`https://www.instagram.com/${w.username}/`} target="_blank" rel="noreferrer">@{w.username}</a>
              {w.follows === true && <span className="text-xs text-ok ml-2">follows you</span>}
              {w.follows === null && <span className="text-xs text-muted ml-2">follow status not shown by Instagram</span>}
              <div className="text-muted text-xs line-clamp-2">“{w.text}”</div>
              {w.notified && <div className="text-[11px] text-muted">Messaged: {[w.notified.public_reply && `reply ${w.notified.public_reply}`, w.notified.dm && `DM ${w.notified.dm}`].filter(Boolean).join(', ')}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Entries({ id }: { id: string }) {
  const [show, setShow] = useState<'' | 'true' | 'false'>('');
  const { data } = useQuery({ queryKey: ['giveaway-entries', id, show], queryFn: () => api.get<any[]>(`/giveaways/${id}/entries${show ? `?eligible=${show}` : ''}`) });
  return (
    <details className="mt-3">
      <summary className="text-sm font-medium cursor-pointer">All entries</summary>
      <select className="input w-auto my-2" value={show} onChange={(e) => setShow(e.target.value as any)} aria-label="Filter entries">
        <option value="">All</option><option value="true">Eligible</option><option value="false">Not eligible</option>
      </select>
      <div className="max-h-64 overflow-y-auto text-xs">
        {(data ?? []).map((e) => (
          <div key={e.comment_id} className="flex gap-2 py-1 border-b border-line">
            <span className="w-28 shrink-0 font-medium truncate">@{e.username}</span>
            <span className="flex-1 text-muted truncate">{e.text}</span>
            <span className={e.eligible ? 'text-ok' : 'text-bad'}>{e.eligible ? 'eligible' : e.reason}</span>
          </div>
        ))}
      </div>
    </details>
  );
}

function EditRules({ g, onClose, onSaved }: { g: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [rules, setRules] = useState({ ...DEFAULT_RULES, ...g.rules });
  const [title, setTitle] = useState(g.title);
  const save = useMutation({ mutationFn: () => api.patch(`/giveaways/${g.id}`, { title, rules }), onSuccess: () => { onSaved(); onClose(); }, onError: (e: Error) => toast.error(e.message) });
  return (
    <Modal open onClose={onClose} title="Edit rules" footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" onClick={() => save.mutate()}>Save</button></>}>
      <Field label="Name"><input className="input" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
      <RulesForm rules={rules} set={(p) => setRules((r: any) => ({ ...r, ...p }))} />
      <p className="text-xs text-muted">Draw again after changing the rules.</p>
    </Modal>
  );
}

function Notify({ g, onClose }: { g: any; onClose: () => void }) {
  const toast = useToast();
  const [message, setMessage] = useState('Congratulations {{username}}! 🎉 You won our giveaway. We sent you a DM.');
  const [pub, setPub] = useState(true);
  const [dm, setDm] = useState(true);
  const [result, setResult] = useState<any[] | null>(null);
  const go = useMutation({ mutationFn: () => api.post(`/giveaways/${g.id}/notify`, { message, public_reply: pub, private_reply: dm }), onSuccess: (r) => setResult(r.results), onError: (e: Error) => toast.error(e.message) });
  return (
    <Modal open onClose={onClose} title={`Message ${g.winners.length} winner(s)`} footer={result ? <button className="btn-accent" onClick={onClose}>Close</button> : <><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={go.isPending || !message.trim() || (!pub && !dm)} onClick={() => go.mutate()}>{go.isPending && <Spinner />} Send to {g.winners.map((w: any) => '@' + w.username).join(', ')}</button></>}>
      {result ? (
        <div className="text-sm space-y-1">{result.map((x) => <div key={x.username}>@{x.username}: {[x.public_reply && `reply ${x.public_reply}`, x.dm && `DM ${x.dm}`].filter(Boolean).join(', ')}</div>)}</div>
      ) : (
        <>
          <Field label="Message" hint="{{username}} becomes @their_name"><textarea className="input" rows={3} maxLength={900} value={message} onChange={(e) => setMessage(e.target.value)} /></Field>
          <div className="space-y-2">
            <Toggle checked={pub} onChange={setPub} label="Reply publicly under their comment" />
            <Toggle checked={dm} onChange={setDm} label="Send them a DM (one private reply to their comment, only within 7 days of the comment)" />
          </div>
          <p className="text-xs text-muted mt-3">This sends real messages to the winners only.</p>
        </>
      )}
    </Modal>
  );
}
