import { FormEvent, ReactNode, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Pin, Plus, RefreshCw, Trash2, XCircle, RotateCcw, ExternalLink, Sparkles, ChevronLeft, ChevronRight, CalendarDays, Link2, Pencil, FlaskConical, Check,
} from 'lucide-react';
import { api, currentWorkspaceId, fmtDate, qs, timeAgo } from '../lib/api';
import { useWorkspace } from '../lib/workspace';
import { Avatar, Badge, CopyField, Empty, Field, Loading, Modal, PageHeader, Spinner, Tabs, TagInput, statusTone, useToast } from '../components/ui';
import { UploadButton } from '../components/MessageEditor';
import { AnalyticsTab, TrackerTab, TrendsTab } from './PinterestInsights';

export interface PinAccount {
  id: string;
  env: 'production' | 'sandbox';
  username: string;
  business_name: string | null;
  profile_image: string | null;
  account_type: string | null;
  follower_count: number | null;
  monthly_views: string | number | null;
  board_count: number | null;
  pin_count: number | null;
  status: string;
  status_message: string | null;
  brand_notes: string;
  can_refresh: boolean;
  token_expires_at: string | null;
  last_synced_at: string | null;
}

export interface Board { board_id: string; name: string; privacy: string | null; pin_count: number | null }

const PIN_ACC_KEY = 'igauto.pinterestAccount';

export function usePinAccounts() {
  const q = useQuery({ queryKey: ['pin-accounts'], queryFn: () => api.get<PinAccount[]>('/pinterest/accounts') });
  const [chosen, setChosen] = useState<string>(() => localStorage.getItem(PIN_ACC_KEY) ?? '');
  const list = q.data ?? [];
  const accountId = list.some((a) => a.id === chosen) ? chosen : list[0]?.id ?? '';
  const choose = (id: string) => {
    setChosen(id);
    localStorage.setItem(PIN_ACC_KEY, id);
  };
  return { accounts: list, isLoading: q.isLoading, accountId, account: list.find((a) => a.id === accountId), choose };
}

export function EnvBadge({ env }: { env: string }) {
  return env === 'sandbox' ? <Badge tone="amber">sandbox</Badge> : <Badge tone="blue">live</Badge>;
}

export function AccountPicker({ accounts, value, onChange, allowAll }: { accounts: PinAccount[]; value: string; onChange: (id: string) => void; allowAll?: boolean }) {
  if (accounts.length <= 1 && !allowAll) return null;
  return (
    <select className="input w-auto" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Pinterest account">
      {allowAll && <option value="">All live accounts</option>}
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>@{a.username}{a.env === 'sandbox' ? ' (sandbox)' : ''}</option>
      ))}
    </select>
  );
}

const TABS = [
  { id: 'pins', label: 'Pins' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'trends', label: 'Trend research' },
  { id: 'tracker', label: 'Keyword tracker' },
  { id: 'analytics', label: 'Analytics' },
  { id: 'accounts', label: 'Accounts & setup' },
];

export interface ComposerSeed {
  pin?: any;
  keyword?: string;
  scheduledAt?: string;
  ideaId?: string;
}

export function PinterestPage() {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const qc = useQueryClient();
  const accs = usePinAccounts();
  const tab = TABS.some((t) => t.id === params.get('tab')) ? params.get('tab')! : accs.accounts.length || accs.isLoading ? 'pins' : 'accounts';
  const [composer, setComposer] = useState<ComposerSeed | null>(null);

  useEffect(() => {
    const e = params.get('error');
    const c = params.get('connected');
    if (e) toast.error(e);
    if (c) {
      toast.ok(`Pinterest account @${c} connected${params.get('env') === 'sandbox' ? ' in sandbox mode' : ''}`);
      qc.invalidateQueries({ queryKey: ['pin-accounts'] });
    }
    if (e || c) {
      const next = new URLSearchParams(params);
      ['error', 'connected', 'env', 'workspace'].forEach((k) => next.delete(k));
      setParams(next, { replace: true });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const setTab = (id: string) => setParams({ tab: id });
  const openComposer = (seed: ComposerSeed = {}) => setComposer(seed);

  return (
    <div>
      <PageHeader
        title="Pinterest"
        subtitle="Schedule Pins, research what people search for on Pinterest, track rising keywords, write Pins with AI and see what works."
        actions={
          <button className="btn-accent" onClick={() => openComposer()} disabled={!accs.accounts.length}>
            <Plus size={15} /> New Pin
          </button>
        }
      />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      {tab === 'pins' && <PinsTab accs={accs} onOpen={openComposer} />}
      {tab === 'calendar' && <CalendarTab accs={accs} onOpen={openComposer} />}
      {tab === 'trends' && <TrendsTab accs={accs} onWrite={(keyword) => openComposer({ keyword })} onTracked={() => setTab('tracker')} />}
      {tab === 'tracker' && <TrackerTab accs={accs} onWrite={(keyword) => openComposer({ keyword })} />}
      {tab === 'analytics' && <AnalyticsTab accs={accs} />}
      {tab === 'accounts' && <AccountsTab />}
      {composer && <PinComposer seed={composer} accs={accs} onClose={() => setComposer(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- accounts & setup

function AccountsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { isOwner, isClient } = useWorkspace();
  const app = useQuery({ queryKey: ['pin-app'], queryFn: () => api.get('/settings/pinterest-app') });
  const accounts = useQuery({ queryKey: ['pin-accounts'], queryFn: () => api.get<PinAccount[]>('/pinterest/accounts') });
  const [token, setToken] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const ws = encodeURIComponent(currentWorkspaceId());
  const invalidate = () => qc.invalidateQueries({ queryKey: ['pin-accounts'] });
  const sync = useMutation({ mutationFn: (id: string) => api.post(`/pinterest/accounts/${id}/sync`), onSuccess: () => { invalidate(); toast.ok('Account and boards updated'); }, onError: (e: Error) => toast.error(e.message) });
  const remove = useMutation({ mutationFn: (id: string) => api.del(`/pinterest/accounts/${id}`), onSuccess: () => { invalidate(); toast.ok('Disconnected'); }, onError: (e: Error) => toast.error(e.message) });
  const paste = useMutation({
    mutationFn: () => api.post('/pinterest/accounts/sandbox-token', { token: token.trim() }),
    onSuccess: (a: any) => { setToken(''); invalidate(); toast.ok(`@${a.username} connected in sandbox mode`); },
    onError: (e: Error) => toast.error(e.message),
  });
  const saveNotes = useMutation({
    mutationFn: ({ id, brand_notes }: { id: string; brand_notes: string }) => api.patch(`/pinterest/accounts/${id}`, { brand_notes }),
    onSuccess: () => { invalidate(); toast.ok('Saved'); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (app.isLoading || accounts.isLoading) return <Loading />;
  const configured = !!app.data?.configured;
  return (
    <div className="grid lg:grid-cols-5 gap-5">
      <div className="lg:col-span-3 space-y-4">
        <div className="card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div>
              <div className="font-semibold">Connected Pinterest accounts</div>
              <p className="text-xs text-muted">Each account belongs to this workspace. A business account gives you analytics.</p>
            </div>
            {configured && (
              <div className="flex gap-2">
                <a className="btn-accent" href={`/oauth/pinterest/start?workspace=${ws}`}><Pin size={14} /> Connect Pinterest</a>
                <a className="btn-outline" href={`/oauth/pinterest/start?env=sandbox&workspace=${ws}`} title="For apps on Trial access"><FlaskConical size={14} /> Connect sandbox</a>
              </div>
            )}
          </div>
          {!configured && (
            <div className="rounded-lg bg-amber-50 text-warn text-sm p-3">
              {isClient ? 'Pinterest is not set up yet. Ask your agency to add the Pinterest app.' : 'Add your Pinterest app first (right side), then connect your account here.'}
            </div>
          )}
          {!accounts.data?.length ? (
            configured && <div className="text-sm text-muted py-4">No Pinterest account yet.</div>
          ) : (
            <div className="divide-y divide-line">
              {accounts.data.map((a) => (
                <div key={a.id} className="py-3">
                  <div className="flex items-center gap-3">
                    <Avatar src={a.profile_image} name={a.username} size={40} />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium flex items-center gap-2 flex-wrap">
                        @{a.username} <EnvBadge env={a.env} /> <Badge tone={statusTone(a.status)}>{a.status.replace('_', ' ')}</Badge>
                        {a.account_type && <span className="text-xs text-muted">{a.account_type === 'BUSINESS' ? 'Business' : 'Personal'}</span>}
                      </div>
                      <div className="text-xs text-muted">
                        {a.follower_count ?? 0} followers · {a.board_count ?? 0} boards · {a.pin_count ?? 0} Pins
                        {a.monthly_views != null && ` · ${Number(a.monthly_views).toLocaleString()} monthly views`}
                        {a.token_expires_at && ` · login ${a.can_refresh ? 'renews automatically' : `runs out ${new Date(a.token_expires_at).toLocaleDateString()}`}`}
                      </div>
                      {a.status_message && <div className="text-xs text-bad mt-0.5">{a.status_message}</div>}
                    </div>
                    <button className="btn-ghost btn-sm" onClick={() => sync.mutate(a.id)} disabled={sync.isPending} title="Refresh profile and boards"><RefreshCw size={13} /></button>
                    <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Disconnect @${a.username}? Its scheduled Pins and stats in igauto are removed (nothing is deleted on Pinterest).`) && remove.mutate(a.id)} title="Disconnect"><Trash2 size={13} /></button>
                  </div>
                  <details className="mt-2 ml-[52px]">
                    <summary className="text-xs text-muted cursor-pointer">About this account (used by the AI Pin writer)</summary>
                    <textarea
                      className="input mt-2 text-sm"
                      rows={3}
                      placeholder="Audience, style, what you sell, words to avoid…"
                      value={notes[a.id] ?? a.brand_notes ?? ''}
                      onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })}
                    />
                    <button className="btn-outline btn-sm mt-2" onClick={() => saveNotes.mutate({ id: a.id, brand_notes: notes[a.id] ?? a.brand_notes ?? '' })}>Save</button>
                  </details>
                </div>
              ))}
            </div>
          )}
        </div>
        {configured && (
          <form className="card p-5" onSubmit={(e: FormEvent) => { e.preventDefault(); paste.mutate(); }}>
            <div className="font-semibold mb-1">Sandbox token (optional)</div>
            <p className="text-xs text-muted mb-3">
              Instead of "Connect sandbox", you can paste a sandbox token from your app page on developers.pinterest.com (Configure &gt; Generate access token &gt; Sandbox). It lasts 30 days.
            </p>
            <div className="flex gap-2">
              <input className="input font-mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="pina_…" />
              <button className="btn-primary" disabled={!token.trim() || paste.isPending}>{paste.isPending ? <Spinner /> : 'Connect'}</button>
            </div>
          </form>
        )}
      </div>
      <div className="lg:col-span-2 space-y-4">
        {!isClient && <PinterestAppCard canEdit={isOwner} />}
        <AccessGuide />
      </div>
    </div>
  );
}

export function PinterestAppCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['pin-app'], queryFn: () => api.get('/settings/pinterest-app') });
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  useEffect(() => {
    if (data?.app_id) setAppId(data.app_id);
  }, [data]);
  const save = useMutation({
    mutationFn: () => api.put('/settings/pinterest-app', { app_id: appId.trim(), app_secret: secret.trim() || undefined }),
    onSuccess: () => { setSecret(''); qc.invalidateQueries({ queryKey: ['pin-app'] }); toast.ok('Pinterest app saved'); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (isLoading) return <Loading />;
  return (
    <form className="card p-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
      <div className="font-semibold mb-1 flex items-center gap-2">Pinterest app {data?.configured ? <Badge tone="green">saved</Badge> : <Badge tone="amber">not set</Badge>}</div>
      <p className="text-xs text-muted mb-3">From your app on developers.pinterest.com (My apps). Stored encrypted; used by every workspace.</p>
      <Field label="App ID">
        <input className="input font-mono" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="1512345" required disabled={!canEdit} />
      </Field>
      <Field label="App secret key" hint={data?.configured ? 'Saved. Leave empty to keep it.' : 'It is never shown again.'}>
        <input className="input font-mono" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={data?.configured ? '••••••••••••' : ''} required={!data?.configured} disabled={!canEdit} />
      </Field>
      {canEdit && <button className="btn-primary" disabled={save.isPending}>{save.isPending ? <Spinner /> : 'Save'}</button>}
      <div className="mt-4 space-y-2 text-xs">
        <div><div className="label">Redirect URI (add it to your app)</div><CopyField value={data?.redirect_uri ?? ''} /></div>
        <div><div className="label">Privacy policy URL</div><CopyField value={data?.privacy_url ?? ''} /></div>
        <div><div className="label">Terms URL</div><CopyField value={data?.terms_url ?? ''} /></div>
      </div>
    </form>
  );
}

function AccessGuide() {
  return (
    <div className="card p-5 text-sm">
      <div className="font-semibold mb-2">Trial access and Standard access</div>
      <p className="text-xs text-muted mb-2">
        A new Pinterest app starts on <b>Trial access</b>: Pinterest lets it create Pins only in its sandbox, where they are visible to you alone. Use "Connect sandbox" to test scheduling. Trends and analytics read your live account.
      </p>
      <div className="font-medium text-xs mb-1">To get Standard access (public Pins):</div>
      <ol className="list-decimal ml-4 text-xs text-muted space-y-1">
        <li>In your app on developers.pinterest.com add the redirect URI shown above, and the privacy policy URL.</li>
        <li>Record your screen: open this page, press Connect Pinterest, log in and allow access, come back here, then schedule a Pin and show it on the Pins tab (or in the sandbox).</li>
        <li>In My apps press Upgrade, check the app details, upload the video and submit. Pinterest usually answers in a few days.</li>
      </ol>
    </div>
  );
}

// ---------------------------------------------------------------- Pins list

type Accs = ReturnType<typeof usePinAccounts>;

const STATUS_FILTERS = [
  { id: '', label: 'All' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'draft', label: 'Drafts' },
  { id: 'published', label: 'Published' },
  { id: 'failed', label: 'Failed' },
];

function Thumb({ url, type }: { url?: string; type: string }) {
  if (!url) return <div className="w-10 h-14 rounded-md bg-line" />;
  if (type === 'video' || /\.(mp4|mov|webm)(\?|$)/i.test(url)) return <div className="w-10 h-14 rounded-md bg-ink text-white text-[9px] flex items-center justify-center">video</div>;
  return <img src={url} alt="" className="w-10 h-14 rounded-md object-cover bg-line" />;
}

function PinsTab({ accs, onOpen }: { accs: Accs; onOpen: (s: ComposerSeed) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const [acc, setAcc] = useState('');
  const pins = useQuery({ queryKey: ['pins', status, acc], queryFn: () => api.get<any[]>(`/pinterest/pins${qs({ status, account_id: acc })}`), refetchInterval: 10_000 });
  const act = useMutation({
    mutationFn: ({ id, a }: { id: string; a: 'cancel' | 'retry' | 'delete' | 'delete_pinterest' }) =>
      a === 'delete' ? api.del(`/pinterest/pins/${id}`) : a === 'delete_pinterest' ? api.del(`/pinterest/pins/${id}?on_pinterest=true`) : api.post(`/pinterest/pins/${id}/${a}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pins'] }),
    onError: (e: Error) => toast.error(e.message),
  });
  if (!accs.isLoading && !accs.accounts.length) {
    return <Empty icon={<Pin size={18} />} title="No Pinterest account yet">Open "Accounts &amp; setup" to add your Pinterest app and connect an account.</Empty>;
  }
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="flex gap-1">
          {STATUS_FILTERS.map((f) => (
            <button key={f.id} className={`btn-sm ${status === f.id ? 'btn-primary' : 'btn-outline'}`} onClick={() => setStatus(f.id)}>{f.label}</button>
          ))}
        </div>
        <AccountPicker accounts={accs.accounts} value={acc} onChange={setAcc} allowAll />
      </div>
      {pins.isLoading ? <Loading /> : !pins.data?.length ? (
        <Empty icon={<CalendarDays size={18} />} title="No Pins here yet">Press New Pin, or open Trend research and write a Pin for a rising keyword.</Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Pin</th><th className="th">Board</th><th className="th">When</th><th className="th">Status</th><th className="th">30 days</th><th className="th" /></tr></thead>
            <tbody>
              {pins.data.map((p) => (
                <tr key={p.id}>
                  <td className="td">
                    <div className="flex items-center gap-3">
                      <Thumb url={p.cover_image_url || p.media_urls[0]} type={p.media_type} />
                      <div className="min-w-0 max-w-xs">
                        <div className="font-medium truncate">{p.title || <span className="text-muted">No title</span>}</div>
                        <div className="text-xs text-muted truncate">{p.description}</div>
                        <div className="text-[11px] text-muted">@{p.account_username} {p.account_env === 'sandbox' && <Badge tone="amber">sandbox</Badge>} · {p.media_type}{p.source !== 'manual' && ` · ${p.source === 'mcp' ? 'by agent' : 'AI'}`}</div>
                      </div>
                    </div>
                  </td>
                  <td className="td text-xs">{p.board_name}</td>
                  <td className="td text-xs whitespace-nowrap">{fmtDate(p.status === 'published' ? p.published_at : p.scheduled_at)}</td>
                  <td className="td">
                    <Badge tone={statusTone(p.status)}>{p.status}</Badge>
                    {p.error && <div className="text-[11px] text-bad max-w-xs mt-1">{p.error}</div>}
                  </td>
                  <td className="td text-xs whitespace-nowrap">
                    {p.impressions != null ? <>{Number(p.impressions).toLocaleString()} views · {p.saves} saves · {p.outbound_clicks} clicks</> : <span className="text-muted">—</span>}
                  </td>
                  <td className="td text-right whitespace-nowrap">
                    {p.pin_url && <a className="btn-ghost btn-sm" href={p.pin_url} target="_blank" rel="noreferrer" title="Open on Pinterest"><ExternalLink size={13} /></a>}
                    {['draft', 'scheduled', 'failed', 'cancelled'].includes(p.status) && <button className="btn-ghost btn-sm" onClick={() => onOpen({ pin: p })} title="Edit"><Pencil size={13} /></button>}
                    {['scheduled', 'draft'].includes(p.status) && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, a: 'cancel' })} title="Cancel"><XCircle size={13} /></button>}
                    {['failed', 'cancelled'].includes(p.status) && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, a: 'retry' })} title="Publish now"><RotateCcw size={13} /></button>}
                    {p.status !== 'publishing' && (
                      <button
                        className="btn-ghost btn-sm text-bad"
                        title="Delete"
                        onClick={() => {
                          if (p.status === 'published') {
                            if (confirm('Also delete this Pin on Pinterest? OK deletes it there too, Cancel only removes it from igauto.')) act.mutate({ id: p.id, a: 'delete_pinterest' });
                            else if (confirm('Remove it from igauto only?')) act.mutate({ id: p.id, a: 'delete' });
                          } else if (confirm('Delete this Pin?')) act.mutate({ id: p.id, a: 'delete' });
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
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

// ---------------------------------------------------------------- calendar

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function CalendarTab({ accs, onOpen }: { accs: Accs; onOpen: (s: ComposerSeed) => void }) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [acc, setAcc] = useState('');
  const cal = useQuery({ queryKey: ['pin-cal', month, acc], queryFn: () => api.get(`/pinterest/calendar${qs({ month, tz, account_id: acc })}`) });
  const [y, m] = month.split('-').map(Number) as [number, number];
  const first = new Date(Date.UTC(y, m - 1, 1));
  const daysIn = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7;
  const today = new Date().toLocaleDateString('en-CA');
  const byDay = useMemo(() => {
    const map: Record<string, any[]> = {};
    for (const p of cal.data?.pins ?? []) (map[p.day] ??= []).push(p);
    return map;
  }, [cal.data]);
  const shift = (n: number) => {
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    setMonth(d.toISOString().slice(0, 7));
  };
  const cells: (number | null)[] = [...Array(lead).fill(null), ...Array.from({ length: daysIn }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <button className="btn-outline btn-sm" onClick={() => shift(-1)} aria-label="Previous month"><ChevronLeft size={14} /></button>
        <div className="font-semibold w-40 text-center">{first.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })}</div>
        <button className="btn-outline btn-sm" onClick={() => shift(1)} aria-label="Next month"><ChevronRight size={14} /></button>
        <button className="btn-ghost btn-sm" onClick={() => setMonth(new Date().toISOString().slice(0, 7))}>Today</button>
        <AccountPicker accounts={accs.accounts} value={acc} onChange={setAcc} allowAll />
        <span className="text-xs text-muted ml-auto">Times in {tz}</span>
      </div>
      {cal.isLoading ? <Loading /> : (
        <div className="card overflow-x-auto">
          <div className="grid grid-cols-7 min-w-[720px]">
            {WEEKDAYS.map((d) => <div key={d} className="th text-center">{d}</div>)}
            {cells.map((d, i) => {
              const key = d ? `${month}-${String(d).padStart(2, '0')}` : '';
              const items = d ? byDay[key] ?? [] : [];
              const past = key && key < today;
              return (
                <div key={i} className={`min-h-[110px] border-b border-r border-line/70 p-1.5 ${!d ? 'bg-paper/60' : ''}`}>
                  {d && (
                    <div className="flex items-center justify-between mb-1">
                      <span className={`text-xs ${key === today ? 'bg-accent text-white rounded-full px-1.5' : 'text-muted'}`}>{d}</span>
                      {!past && accs.accounts.length > 0 && (
                        <button className="text-muted hover:text-ink" title="New Pin on this day" onClick={() => onOpen({ scheduledAt: `${key}T09:00` })}><Plus size={12} /></button>
                      )}
                    </div>
                  )}
                  <div className="space-y-1">
                    {items.map((p) => (
                      <button
                        key={p.id}
                        onClick={() => (p.status === 'published' && p.pin_url ? window.open(p.pin_url, '_blank') : ['draft', 'scheduled', 'failed', 'cancelled'].includes(p.status) && onOpen({ pin: p }))}
                        className={`w-full text-left rounded-md px-1.5 py-1 text-[11px] leading-tight flex gap-1.5 items-center ${p.status === 'published' ? 'bg-green-50' : p.status === 'failed' ? 'bg-red-50' : p.status === 'cancelled' ? 'bg-black/5 line-through' : 'bg-amber-50'}`}
                        title={`${p.title || 'Pin'} · ${p.board_name} · ${p.status}`}
                      >
                        {p.media_urls?.[0] && p.media_type !== 'video' ? <img src={p.media_urls[0]} alt="" className="w-4 h-6 object-cover rounded-sm shrink-0" /> : null}
                        <span className="truncate">{new Date(p.scheduled_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} {p.title || p.board_name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- composer

function toLocalInput(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function Counter({ n, max }: { n: number; max: number }) {
  return <span className={`text-[11px] ${n > max ? 'text-bad' : 'text-muted'}`}>{n}/{max}</span>;
}

export function PinComposer({ seed, accs, onClose }: { seed: ComposerSeed; accs: Accs; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const editing = seed.pin;
  const [accountId, setAccountId] = useState<string>(editing?.account_id ?? accs.accountId);
  const account = accs.accounts.find((a) => a.id === accountId);
  const boards = useQuery({ queryKey: ['pin-boards', accountId], queryFn: () => api.get<Board[]>(`/pinterest/accounts/${accountId}/boards`), enabled: !!accountId });
  const [board, setBoard] = useState<string>(editing?.board_id ?? '');
  const [newBoard, setNewBoard] = useState('');
  const [mediaType, setMediaType] = useState<'image' | 'carousel' | 'video'>(editing?.media_type ?? 'image');
  const [urls, setUrls] = useState<string[]>(editing?.media_urls ?? []);
  const [urlText, setUrlText] = useState('');
  const [cover, setCover] = useState<string>(editing?.cover_image_url ?? '');
  const [title, setTitle] = useState<string>(editing?.title ?? '');
  const [description, setDescription] = useState<string>(editing?.description ?? '');
  const [link, setLink] = useState<string>(editing?.link ?? '');
  const [alt, setAlt] = useState<string>(editing?.alt_text ?? '');
  const [keywords, setKeywords] = useState<string[]>(editing?.keywords ?? (seed.keyword ? [seed.keyword] : []));
  const [ai, setAi] = useState<string[]>(editing?.ai_disclosure ?? []);
  const [when, setWhen] = useState<'now' | 'later'>(editing || seed.scheduledAt ? 'later' : 'now');
  const [at, setAt] = useState<string>(editing ? toLocalInput(new Date(editing.scheduled_at)) : seed.scheduledAt ?? toLocalInput(new Date(Date.now() + 3600_000)));
  const [showAi, setShowAi] = useState(!!seed.keyword && !editing);
  const [fromAi, setFromAi] = useState(false);

  useEffect(() => {
    if (!editing && boards.data?.length && !board) setBoard(boards.data[0]!.board_id);
  }, [boards.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const createBoard = useMutation({
    mutationFn: (name: string) => api.post<Board>(`/pinterest/accounts/${accountId}/boards`, { name }),
    onSuccess: (b) => { qc.invalidateQueries({ queryKey: ['pin-boards', accountId] }); setBoard(b.board_id); setNewBoard(''); toast.ok(`Board "${b.name}" created`); },
    onError: (e: Error) => toast.error(e.message),
  });

  const save = useMutation({
    mutationFn: (draft: boolean) => {
      const payload: any = {
        board, media_type: mediaType, media_urls: urls, cover_image_url: mediaType === 'video' && cover ? cover : null, title, description,
        link: link.trim() || null, alt_text: alt.trim() || null, keywords, ai_disclosure: ai, draft,
        scheduled_at: when === 'later' ? new Date(at).toISOString() : editing ? new Date().toISOString() : undefined,
      };
      if (editing) return api.patch(`/pinterest/pins/${editing.id}`, payload);
      return api.post('/pinterest/pins', { ...payload, account_id: accountId, source: fromAi ? 'ai' : 'manual' });
    },
    onSuccess: (_r, draft) => {
      qc.invalidateQueries({ queryKey: ['pins'] });
      qc.invalidateQueries({ queryKey: ['pin-cal'] });
      toast.ok(draft ? 'Draft saved' : when === 'now' ? 'Publishing now…' : 'Pin scheduled');
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const addUrl = (u: string) => {
    const v = u.trim();
    if (!v) return;
    setUrls((cur) => (mediaType === 'carousel' ? [...cur, v].slice(0, 5) : [v]));
    setUrlText('');
  };
  const max = mediaType === 'carousel' ? 5 : 1;
  const ready = !!accountId && !!board && urls.length >= (mediaType === 'carousel' ? 2 : 1) && title.length <= 100 && description.length <= 800;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={editing ? 'Edit Pin' : 'New Pin'}
      footer={
        <>
          <button className="btn-outline" onClick={() => save.mutate(true)} disabled={!ready || save.isPending}>Save draft</button>
          <button className="btn-accent" onClick={() => save.mutate(false)} disabled={!ready || save.isPending}>
            {save.isPending ? <Spinner /> : when === 'now' ? 'Publish now' : 'Schedule'}
          </button>
        </>
      }
    >
      {account?.env === 'sandbox' && (
        <div className="rounded-lg bg-amber-50 text-warn text-xs p-2.5 mb-4">Sandbox account: the Pin is created in Pinterest's sandbox and only you can see it. Video Pins are not available there.</div>
      )}
      <div className="grid md:grid-cols-2 gap-x-5">
        <div>
          {!editing && accs.accounts.length > 1 && (
            <Field label="Account">
              <select className="input" value={accountId} onChange={(e) => { setAccountId(e.target.value); setBoard(''); }}>
                {accs.accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}{a.env === 'sandbox' ? ' (sandbox)' : ''}</option>)}
              </select>
            </Field>
          )}
          <Field label="Board">
            <div className="flex gap-2">
              <select className="input" value={board} onChange={(e) => setBoard(e.target.value)} disabled={boards.isLoading}>
                <option value="">{boards.isLoading ? 'Loading…' : 'Pick a board'}</option>
                {(boards.data ?? []).map((b) => <option key={b.board_id} value={b.board_id}>{b.name}{b.privacy === 'SECRET' ? ' (secret)' : ''}</option>)}
              </select>
              <button type="button" className="btn-ghost btn-sm" title="Reload boards" onClick={() => api.get(`/pinterest/accounts/${accountId}/boards?refresh=true`).then(() => qc.invalidateQueries({ queryKey: ['pin-boards', accountId] })).catch((e) => toast.error(e.message))}><RefreshCw size={13} /></button>
            </div>
            <div className="flex gap-2 mt-2">
              <input className="input" placeholder="or create a new board" value={newBoard} onChange={(e) => setNewBoard(e.target.value)} />
              <button type="button" className="btn-outline btn-sm" disabled={!newBoard.trim() || createBoard.isPending} onClick={() => createBoard.mutate(newBoard.trim())}>Create</button>
            </div>
          </Field>
          <Field label="Pin type">
            <div className="flex gap-1">
              {(['image', 'carousel', 'video'] as const).map((t) => (
                <button key={t} type="button" className={`btn-sm ${mediaType === t ? 'btn-primary' : 'btn-outline'}`} onClick={() => { setMediaType(t); setUrls((u) => (t === 'carousel' ? u : u.slice(0, 1))); }} disabled={t === 'video' && account?.env === 'sandbox'}>
                  {t === 'image' ? 'Image' : t === 'carousel' ? 'Carousel (2-5)' : 'Video'}
                </button>
              ))}
            </div>
          </Field>
          <Field label={mediaType === 'video' ? 'Video' : mediaType === 'carousel' ? `Images (${urls.length}/5)` : 'Image'} hint="Vertical 2:3 works best (1000 x 1500). Upload here or paste a public link.">
            <div className="flex flex-wrap gap-2 mb-2">
              {urls.map((u, i) => (
                <div key={u + i} className="relative">
                  <Thumb url={u} type={mediaType} />
                  <button type="button" className="absolute -top-1.5 -right-1.5 bg-white rounded-full border border-line" onClick={() => setUrls(urls.filter((_, j) => j !== i))} aria-label="Remove"><XCircle size={13} /></button>
                </div>
              ))}
            </div>
            {urls.length < max && (
              <div className="flex gap-2">
                <input className="input" value={urlText} onChange={(e) => setUrlText(e.target.value)} placeholder="https://…" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addUrl(urlText); } }} />
                <button type="button" className="btn-outline btn-sm" onClick={() => addUrl(urlText)} disabled={!urlText.trim()}><Link2 size={13} /> Add</button>
                <UploadButton accept={mediaType === 'video' ? 'video/mp4,video/quicktime' : 'image/jpeg,image/png,image/webp'} onUploaded={(u) => addUrl(u)} />
              </div>
            )}
          </Field>
          {mediaType === 'video' && (
            <Field label="Cover image (optional)" hint="Without one, Pinterest uses a frame from the video.">
              <div className="flex gap-2">
                <input className="input" value={cover} onChange={(e) => setCover(e.target.value)} placeholder="https://…" />
                <UploadButton accept="image/jpeg,image/png" onUploaded={(u) => setCover(u)} />
              </div>
            </Field>
          )}
          <Field label="When">
            <div className="flex gap-3 text-sm mb-2">
              <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Now</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Later</label>
            </div>
            {when === 'later' && <input type="datetime-local" className="input" value={at} onChange={(e) => setAt(e.target.value)} />}
          </Field>
        </div>
        <div>
          <div className="flex justify-end mb-2">
            <button type="button" className={`btn-sm ${showAi ? 'btn-primary' : 'btn-outline'}`} onClick={() => setShowAi(!showAi)}><Sparkles size={13} /> Write with AI</button>
          </div>
          {showAi && (
            <AiWriter
              accountId={accountId}
              initialKeyword={seed.keyword}
              link={link}
              mediaType={mediaType}
              onUse={(v) => {
                setTitle(v.title);
                setDescription(v.description);
                setAlt(v.alt_text);
                setKeywords(v.keywords);
                setFromAi(true);
                if (v.board.board_id) setBoard(v.board.board_id);
                else if (v.board.name) setNewBoard(v.board.name);
                setShowAi(false);
              }}
            />
          )}
          <Field label="Title">
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} placeholder="What the Pin is about, with your main keyword" />
            <div className="text-right"><Counter n={title.length} max={100} /></div>
          </Field>
          <Field label="Description">
            <textarea className="input" rows={5} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Natural sentences with the words people search for" />
            <div className="text-right"><Counter n={description.length} max={800} /></div>
          </Field>
          <Field label="Link (where the Pin leads)">
            <input className="input" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://your-site.com/page" />
          </Field>
          <Field label="Alt text">
            <input className="input" value={alt} onChange={(e) => setAlt(e.target.value)} maxLength={500} placeholder="Describe the image for screen readers" />
          </Field>
          <Field label="Target keywords" hint="Kept with the Pin for your planning.">
            <TagInput value={keywords} onChange={setKeywords} placeholder="budget planner" />
          </Field>
          <Field label="AI label (Pinterest)" hint="Pinterest asks you to label media made or edited with AI.">
            <div className="flex flex-col gap-1 text-sm">
              {[
                ['AI_MODIFIED', 'Image or video made or edited with AI'],
                ['SYNTHETIC_PERFORMER', 'Shows an AI-generated person'],
              ].map(([k, l]) => (
                <label key={k} className="flex items-center gap-2">
                  <input type="checkbox" checked={ai.includes(k!)} onChange={(e) => setAi(e.target.checked ? [...ai, k!] : ai.filter((x) => x !== k))} /> {l}
                </label>
              ))}
            </div>
          </Field>
        </div>
      </div>
    </Modal>
  );
}

export interface PinVariant {
  title: string;
  description: string;
  alt_text: string;
  keywords: string[];
  board: { board_id: string | null; name: string; is_new: boolean; reason: string };
  image_idea: string;
}

function AiWriter({ accountId, initialKeyword, link, mediaType, onUse }: { accountId: string; initialKeyword?: string; link: string; mediaType: string; onUse: (v: PinVariant) => void }) {
  const toast = useToast();
  const [keywords, setKeywords] = useState<string[]>(initialKeyword ? [initialKeyword] : []);
  const [topic, setTopic] = useState('');
  const [ideaId, setIdeaId] = useState('');
  const [notes, setNotes] = useState('');
  const scripts = useQuery({ queryKey: ['pin-ai-scripts'], queryFn: () => api.get<any[]>('/pinterest/ai/scripts') });
  const run = useMutation({
    mutationFn: () => api.post('/pinterest/ai/write', { account_id: accountId || null, keywords, topic: topic.trim() || undefined, idea_id: ideaId || null, link: link.trim() || null, media_type: mediaType, notes: notes.trim() || undefined, count: 3 }),
    onError: (e: Error) => toast.error(e.message),
  });
  const res: any = run.data;
  return (
    <div className="rounded-xl border border-accent/30 bg-accent-soft/40 p-3 mb-4">
      <div className="text-xs font-medium mb-2 flex items-center gap-1"><Sparkles size={12} /> AI Pin writer</div>
      <TagInput value={keywords} onChange={setKeywords} placeholder="Keywords (press Enter)" />
      <textarea className="input mt-2 text-sm" rows={2} value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="What is the Pin about? (optional)" />
      {!!scripts.data?.length && (
        <select className="input mt-2 text-sm" value={ideaId} onChange={(e) => setIdeaId(e.target.value)}>
          <option value="">Or turn a Reel script into a Pin…</option>
          {scripts.data.map((s) => <option key={s.id} value={s.id}>{s.title || 'Reel script'}</option>)}
        </select>
      )}
      <input className="input mt-2 text-sm" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes for the AI (tone, offer, audience)" />
      <button type="button" className="btn-accent btn-sm mt-2" onClick={() => run.mutate()} disabled={run.isPending || (!keywords.length && !topic.trim() && !ideaId)}>
        {run.isPending ? <><Spinner /> Writing…</> : 'Write 3 versions'}
      </button>
      {res && (
        <div className="mt-3 space-y-2">
          {res.keyword_stats?.map((s: any) => (
            <div key={s.keyword} className="text-[11px] text-muted">"{s.keyword}" in your tracker: #{s.rank}, week {s.pct_growth_wow ?? '?'}%, month {s.pct_growth_mom ?? '?'}%</div>
          ))}
          {res.variants.map((v: PinVariant, i: number) => (
            <div key={i} className="bg-white rounded-lg border border-line p-2.5">
              <div className="font-medium text-sm">{v.title}</div>
              <div className="text-xs text-muted mt-1 line-clamp-4">{v.description}</div>
              <div className="text-[11px] mt-1">Board: <b>{v.board.name}</b>{v.board.is_new && ' (new)'} {v.board.reason && <span className="text-muted">· {v.board.reason}</span>}</div>
              {v.image_idea && <div className="text-[11px] text-muted mt-0.5">Image: {v.image_idea}</div>}
              <button type="button" className="btn-outline btn-sm mt-2" onClick={() => onUse(v)}><Check size={12} /> Use this</button>
            </div>
          ))}
          {!!res.board_ideas?.length && <div className="text-[11px] text-muted">Board ideas: {res.board_ideas.map((b: any) => b.name).join(', ')}</div>}
          <div className="text-[10px] text-muted">Written by {res.provider} ({res.model})</div>
        </div>
      )}
    </div>
  );
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="text-2xl font-semibold mt-1">{value}</div>
      {sub && <div className="text-xs text-muted mt-0.5">{sub}</div>}
    </div>
  );
}

export { timeAgo };
