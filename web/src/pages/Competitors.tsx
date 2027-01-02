import { FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Binoculars, ExternalLink, Pause, Play, Plus, RefreshCw, Search, Trash2, Pencil, Image as ImageIcon, Eye, Heart, MessageCircle, Clapperboard } from 'lucide-react';
import { WriteScriptModal } from '../components/WriteScript';
import { api, fmtDate, qs, timeAgo } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Avatar, Badge, Empty, Field, Loading, Modal, PageHeader, Tabs, TagInput, Toggle, statusTone, useToast } from '../components/ui';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const fmtNum = (n: number | null | undefined) =>
  n == null ? '—' : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}K` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);

function busy(n: any) {
  return ['queued', 'running'].includes(n?.scan_status) || ['queued', 'running'].includes(n?.discovery_status);
}

export function CompetitorsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const niches = useQuery({
    queryKey: ['niches'],
    queryFn: () => api.get<any[]>('/competitors/niches'),
    refetchInterval: (q) => ((q.state.data as any[] | undefined)?.some(busy) ? 3000 : 30000),
  });
  const [sel, setSel] = useState('');
  const [editing, setEditing] = useState<any | null>(null);
  const list = niches.data ?? [];
  const niche = list.find((n) => n.id === sel) ?? list[0];
  useEffect(() => {
    if (!sel && list[0]) setSel(list[0].id);
  }, [list, sel]);

  const action = useMutation({
    mutationFn: ({ id, a }: { id: string; a: 'scan' | 'discover' | 'delete' }) => (a === 'delete' ? api.del(`/competitors/niches/${id}`) : api.post(`/competitors/niches/${id}/${a}`)),
    onSuccess: (r: any, v) => {
      qc.invalidateQueries({ queryKey: ['niches'] });
      if (v.a === 'delete') {
        setSel('');
        toast.ok('Niche deleted');
      } else toast.ok(r?.queued === false ? r.message : v.a === 'scan' ? 'Scan started' : 'Looking for competitors…');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div>
      <PageHeader
        title="Competitors"
        subtitle="Track pages in a niche and find their outlier posts: posts that did far better than that page usually does."
        actions={<button className="btn-accent" onClick={() => setEditing({})}><Plus size={15} /> New niche</button>}
      />
      {niches.isLoading ? <Loading /> : !list.length ? (
        <Empty icon={<Binoculars size={18} />} title="No niches yet">
          Add a niche and how many competitor pages you want. igauto finds them (with Apify) or uses the usernames you give, scans them on the days you pick, and saves their outlier posts for you and your AI agents.
        </Empty>
      ) : (
        <>
          <div className="flex flex-wrap gap-2 mb-4">
            {list.map((n) => (
              <button key={n.id} onClick={() => setSel(n.id)} className={`btn btn-sm ${niche?.id === n.id ? 'bg-ink text-white' : 'btn-outline'}`}>
                {n.name}
                {n.platform !== 'instagram' && <span className={`chip ${niche?.id === n.id ? 'bg-white/15 text-white' : 'bg-black/5 text-muted'}`}>{n.platform === 'youtube' ? 'YouTube' : 'TikTok'}</span>}
                <span className={`chip ${niche?.id === n.id ? 'bg-white/15 text-white' : 'bg-black/5 text-muted'}`}>{n.outlier_count}</span>
                {!n.active && <span className="text-[10px] opacity-70">paused</span>}
              </button>
            ))}
          </div>
          {niche && (
            <NicheView
              niche={niche}
              onEdit={() => setEditing(niche)}
              onAction={(a) => {
                if (a === 'delete' && !confirm(`Delete the niche "${niche.name}" with its competitors and saved posts?`)) return;
                action.mutate({ id: niche.id, a });
              }}
              pending={action.isPending}
            />
          )}
        </>
      )}
      {editing && <NicheEditor niche={editing} onClose={() => setEditing(null)} onSaved={(id) => setSel(id)} />}
    </div>
  );
}

function NicheView({ niche, onEdit, onAction, pending }: { niche: any; onEdit: () => void; onAction: (a: 'scan' | 'discover' | 'delete') => void; pending: boolean }) {
  const [tab, setTab] = useState('outliers');
  const days = (niche.scan_days ?? []).map((d: number) => DAYS[d]).join(', ');
  const scanBusy = ['queued', 'running'].includes(niche.scan_status);
  const discBusy = ['queued', 'running'].includes(niche.discovery_status);
  return (
    <div>
      <div className="card p-4 mb-4">
        <div className="flex flex-wrap items-start gap-4 justify-between">
          <div className="min-w-0">
            <div className="font-semibold text-lg flex items-center gap-2">{niche.name} <Badge tone={niche.platform === 'tiktok' ? 'purple' : niche.platform === 'youtube' ? 'red' : 'blue'}>{niche.platform === 'tiktok' ? 'TikTok' : niche.platform === 'youtube' ? 'YouTube' : 'Instagram'}</Badge></div>
            <div className="text-sm text-muted mt-0.5">
              Tracking <b className="text-ink">{niche.competitor_count}</b> of {niche.target_count} pages · {niche.post_count} posts saved · outlier at {Number(niche.outlier_threshold)}x the page's median
            </div>
            <div className="text-sm text-muted">
              Scans {days} at {String(niche.scan_hour).padStart(2, '0')}:00 ({niche.timezone}) · {niche.active ? <>next {fmtDate(niche.next_scan_at)}</> : <Badge tone="amber">schedule paused</Badge>}
            </div>
            {!!(niche.keywords?.length || niche.hashtags?.length) && (
              <div className="flex flex-wrap gap-1 mt-2">
                {niche.keywords.map((k: string) => <Badge key={'k' + k}>{k}</Badge>)}
                {niche.hashtags.map((h: string) => <Badge key={'h' + h} tone="blue">#{h}</Badge>)}
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn-outline" onClick={() => onAction('discover')} disabled={pending || discBusy} title="Search Instagram for more pages in this niche (uses Apify)">
              <Search size={15} /> {discBusy ? 'Finding…' : 'Find competitors'}
            </button>
            <button className="btn-primary" onClick={() => onAction('scan')} disabled={pending || scanBusy}>
              <RefreshCw size={15} className={scanBusy ? 'animate-spin' : ''} /> {scanBusy ? 'Scanning…' : 'Scan now'}
            </button>
            <button className="btn-ghost" onClick={onEdit} title="Edit"><Pencil size={15} /></button>
            <button className="btn-ghost text-bad" onClick={() => onAction('delete')} title="Delete"><Trash2 size={15} /></button>
          </div>
        </div>
        <div className="grid sm:grid-cols-2 gap-2 mt-3 text-xs">
          <StatusLine label="Last scan" status={niche.scan_status} when={niche.last_scan_at} message={niche.scan_message} />
          <StatusLine label="Finding pages" status={niche.discovery_status} when={niche.last_discovery_at} message={niche.discovery_message} />
        </div>
      </div>
      <Tabs
        tabs={[{ id: 'outliers', label: 'Outlier posts' }, { id: 'competitors', label: `Competitors (${niche.competitor_count})` }, { id: 'posts', label: 'All posts' }, { id: 'scans', label: 'Scan history' }]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'outliers' && <PostGrid nicheId={niche.id} outliers />}
      {tab === 'posts' && <PostGrid nicheId={niche.id} />}
      {tab === 'competitors' && <CompetitorTable niche={niche} />}
      {tab === 'scans' && <ScanTable nicheId={niche.id} />}
    </div>
  );
}

function StatusLine({ label, status, when, message }: { label: string; status: string; when: string | null; message: string | null }) {
  return (
    <div className="rounded-lg bg-paper px-3 py-2">
      <span className="text-muted">{label}: </span>
      <Badge tone={status === 'error' ? 'red' : ['queued', 'running'].includes(status) ? 'amber' : status === 'done' ? 'green' : 'gray'}>{status}</Badge>{' '}
      <span className="text-muted">{when ? timeAgo(when) : 'never'}</span>
      {message && <div className="mt-1 text-ink/80">{message}</div>}
    </div>
  );
}

function PostGrid({ nicheId, outliers }: { nicheId: string; outliers?: boolean }) {
  const [sort, setSort] = useState(outliers ? 'score' : 'recent');
  const [since, setSince] = useState('');
  const posts = useQuery({
    queryKey: ['competitor-posts', nicheId, outliers, sort, since],
    queryFn: () => api.get<any[]>(`/competitors/posts${qs({ niche_id: nicheId, outliers: outliers ? 'true' : undefined, sort, since_days: since, limit: 120 })}`),
    refetchInterval: 20000,
  });
  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-3 items-center">
        <select className="input w-auto" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
          <option value="score">Highest outlier score</option>
          <option value="recent">Newest</option>
          <option value="views">Most views</option>
          <option value="engagement">Most likes + comments</option>
        </select>
        <select className="input w-auto" value={since} onChange={(e) => setSince(e.target.value)} aria-label="Posted within">
          <option value="">Any time</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
        </select>
      </div>
      {posts.isLoading ? <Loading /> : !posts.data?.length ? (
        <Empty icon={<ImageIcon size={18} />} title={outliers ? 'No outlier posts yet' : 'No posts yet'}>
          {outliers ? 'Outliers show up after a scan, once a page has at least 5 posts older than a day to compare with.' : 'Run a scan to read the latest posts of each competitor.'}
        </Empty>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
          {posts.data.map((p) => <PostCard key={p.id} p={p} />)}
        </div>
      )}
    </div>
  );
}

function PostCard({ p }: { p: any }) {
  const [imgErr, setImgErr] = useState(false);
  const [write, setWrite] = useState(false);
  const img = p.thumbnail_url || (p.media_type !== 'VIDEO' ? p.media_url : null);
  return (
    <div className="card overflow-hidden flex flex-col hover:border-accent/50 transition">
      <a href={p.permalink ?? '#'} target="_blank" rel="noreferrer" className={`relative ${p.platform === 'youtube' && p.product_type !== 'SHORT' ? 'aspect-video' : 'aspect-[4/5]'} bg-line block`} title={p.platform === 'tiktok' ? 'Open on TikTok' : p.platform === 'youtube' ? 'Open on YouTube' : 'Open on Instagram'}>
        {img && !imgErr ? <img src={img} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setImgErr(true)} className="absolute inset-0 w-full h-full object-cover" /> : (
          <div className="absolute inset-0 flex items-center justify-center text-muted text-xs"><ImageIcon size={18} /></div>
        )}
        {p.outlier_score != null && (
          <span className={`absolute top-2 left-2 chip ${p.is_outlier ? 'bg-accent text-white' : 'bg-white/90 text-ink'}`}>
            {Number(p.outlier_score).toFixed(1)}x {p.metric === 'views' ? 'views' : 'engagement'}
          </span>
        )}
        {p.product_type && <span className="absolute top-2 right-2 chip bg-black/60 text-white">{p.product_type === 'REELS' ? 'Reel' : p.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : p.media_type === 'VIDEO' ? 'Video' : 'Photo'}</span>}
      </a>
      <div className="p-2.5 text-xs flex-1 flex flex-col gap-1">
        <div className="font-medium">@{p.username}</div>
        <div className="text-muted line-clamp-2">{p.caption || 'No caption'}</div>
        <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-muted mt-auto pt-1">
          {p.view_count != null && <span className="inline-flex items-center gap-0.5"><Eye size={12} />{fmtNum(p.view_count)}</span>}
          <span className="inline-flex items-center gap-0.5"><Heart size={12} />{fmtNum(p.like_count)}</span>
          <span className="inline-flex items-center gap-0.5"><MessageCircle size={12} />{fmtNum(p.comments_count)}</span>
          <span>{p.posted_at ? timeAgo(p.posted_at) : ''}</span>
        </div>
        <button className="btn-outline btn-sm mt-1.5 justify-center" onClick={() => setWrite(true)}><Clapperboard size={13} /> Write Reel script</button>
      </div>
      {write && <WriteScriptModal open postIds={[p.id]} onClose={() => setWrite(false)} />}
    </div>
  );
}

function CompetitorTable({ niche }: { niche: any }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [names, setNames] = useState('');
  const rows = useQuery({ queryKey: ['competitors', niche.id], queryFn: () => api.get<any[]>(`/competitors/niches/${niche.id}/competitors`), refetchInterval: 15000 });
  const add = useMutation({
    mutationFn: () => api.post(`/competitors/niches/${niche.id}/competitors`, { usernames: names }),
    onSuccess: (r: any) => {
      setNames('');
      qc.invalidateQueries({ queryKey: ['competitors', niche.id] });
      qc.invalidateQueries({ queryKey: ['niches'] });
      const parts = [`Added ${r.added.length}`];
      if (r.existing.length) parts.push(`${r.existing.length} already tracked`);
      if (r.invalid.length) parts.push(`not valid: ${r.invalid.join(', ')}`);
      if (r.skipped_own_accounts.length) parts.push(`skipped your own: ${r.skipped_own_accounts.join(', ')}`);
      (r.invalid.length ? toast.error : toast.ok)(parts.join(' · '));
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const act = useMutation({
    mutationFn: ({ id, a }: { id: string; a: 'pause' | 'resume' | 'delete' }) =>
      a === 'delete' ? api.del(`/competitors/${id}`) : api.patch(`/competitors/${id}`, { status: a === 'pause' ? 'paused' : 'active' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['competitors', niche.id] });
      qc.invalidateQueries({ queryKey: ['niches'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div className="grid lg:grid-cols-4 gap-4">
      <div className="lg:col-span-3 card overflow-x-auto self-start">
        {rows.isLoading ? <Loading /> : !rows.data?.length ? (
          <p className="p-5 text-sm text-muted">No competitors yet. Add usernames on the right, or use Find competitors.</p>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Page</th><th className="th">Followers</th><th className="th">Outliers</th><th className="th">Read with</th><th className="th">Last scan</th><th className="th" /></tr></thead>
            <tbody>
              {rows.data.map((c) => (
                <tr key={c.id} className={c.status === 'paused' ? 'opacity-60' : ''}>
                  <td className="td">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Avatar src={c.profile_picture_url} name={c.username} size={30} />
                      <div className="min-w-0">
                        <a className="font-medium hover:underline inline-flex items-center gap-1" href={niche.platform === 'tiktok' ? `https://www.tiktok.com/@${c.username}` : niche.platform === 'youtube' ? (/^UC[A-Za-z0-9_-]{22}$/.test(c.username) ? `https://www.youtube.com/channel/${c.username}` : `https://www.youtube.com/@${c.username}`) : `https://www.instagram.com/${c.username}/`} target="_blank" rel="noreferrer">{niche.platform === 'youtube' && c.name ? c.name : `@${c.username}`} <ExternalLink size={11} /></a>
                        <div className="text-[11px] text-muted truncate max-w-[260px]" title={c.biography ?? ''}>{c.name ?? ''}{c.category ? ` · ${c.category}` : ''}</div>
                        {c.status !== 'active' && <div className="mt-0.5"><Badge tone={statusTone(c.status)}>{c.status}</Badge> {c.status_message && <span className="text-[11px] text-muted">{c.status_message}</span>}</div>}
                      </div>
                    </div>
                  </td>
                  <td className="td">{fmtNum(c.followers_count)}</td>
                  <td className="td">{c.outlier_count}{c.best_score ? <span className="text-muted text-xs"> · best {Number(c.best_score).toFixed(1)}x</span> : null}</td>
                  <td className="td text-xs">{c.data_source === 'official' && niche.platform === 'youtube' ? <Badge tone="green">YouTube API</Badge> : c.data_source === 'official' && niche.platform !== 'tiktok' ? <Badge tone="green">Meta API</Badge> : c.data_source === 'apify' ? <Badge tone="blue">Apify</Badge> : '—'}<div className="text-muted mt-0.5">{c.source.replace('apify_', 'found by ')}</div></td>
                  <td className="td text-xs">{timeAgo(c.last_scanned_at)}</td>
                  <td className="td text-right whitespace-nowrap">
                    {c.status === 'paused'
                      ? <button className="btn-ghost btn-sm" title="Resume" onClick={() => act.mutate({ id: c.id, a: 'resume' })}><Play size={14} /></button>
                      : <button className="btn-ghost btn-sm" title="Pause" onClick={() => act.mutate({ id: c.id, a: 'pause' })}><Pause size={14} /></button>}
                    <button className="btn-ghost btn-sm text-bad" title="Remove" onClick={() => confirm(`Stop tracking @${c.username} and delete its saved posts?`) && act.mutate({ id: c.id, a: 'delete' })}><Trash2 size={14} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <form className="card p-4 self-start" onSubmit={(e: FormEvent) => { e.preventDefault(); add.mutate(); }}>
        <div className="font-semibold mb-1">Add pages</div>
        <p className="text-xs text-muted mb-3">Usernames or profile links, one per line or separated by commas. Adding by hand is free.</p>
        <textarea className="input min-h-28 font-mono text-xs" value={names} onChange={(e) => setNames(e.target.value)} placeholder={niche.platform === 'tiktok' ? '@page_one\nhttps://www.tiktok.com/@page_two' : niche.platform === 'youtube' ? '@channel_handle\nhttps://www.youtube.com/@another\nhttps://www.youtube.com/channel/UC...' : '@page_one\nhttps://instagram.com/page_two'} />
        <button className="btn-primary mt-3 w-full" disabled={!names.trim() || add.isPending}>Add and scan</button>
      </form>
    </div>
  );
}

function ScanTable({ nicheId }: { nicheId: string }) {
  const scans = useQuery({ queryKey: ['competitor-scans', nicheId], queryFn: () => api.get<any[]>(`/competitors/scans${qs({ niche_id: nicheId, limit: 50 })}`), refetchInterval: 10000 });
  if (scans.isLoading) return <Loading />;
  if (!scans.data?.length) return <p className="text-sm text-muted">No scans yet.</p>;
  return (
    <div className="card overflow-x-auto">
      <table className="w-full">
        <thead><tr><th className="th">When</th><th className="th">Type</th><th className="th">Result</th><th className="th">Meta API calls</th><th className="th">Apify</th><th className="th">Notes</th></tr></thead>
        <tbody>
          {scans.data.map((s) => (
            <tr key={s.id}>
              <td className="td text-xs whitespace-nowrap">{fmtDate(s.started_at)}<div className="text-muted">{s.trigger}</div></td>
              <td className="td text-xs">{s.kind === 'discovery' ? 'Find pages' : 'Scan'}</td>
              <td className="td text-xs whitespace-nowrap">
                <Badge tone={s.status === 'done' ? 'green' : s.status === 'partial' ? 'amber' : s.status === 'running' ? 'amber' : 'red'}>{s.status}</Badge>
                <div className="text-muted mt-0.5">{s.kind === 'discovery' ? `${s.competitors_added} added` : `${s.profiles_checked} pages · ${s.posts_saved} posts · ${s.outliers_found} outliers`}</div>
              </td>
              <td className="td text-xs">{s.official_calls}</td>
              <td className="td text-xs whitespace-nowrap">{s.apify_runs} runs{Number(s.apify_cost_usd) > 0 ? ` · $${Number(s.apify_cost_usd).toFixed(3)}` : ''}</td>
              <td className="td text-xs max-w-md">{s.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NicheEditor({ niche, onClose, onSaved }: { niche: any; onClose: () => void; onSaved: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { accounts } = useAccounts();
  const isNew = !niche.id;
  const apify = useQuery({ queryKey: ['apify-settings'], queryFn: () => api.get('/settings/apify') });
  const [f, setF] = useState(() => ({
    name: niche.name ?? '',
    keywords: niche.keywords ?? [],
    hashtags: niche.hashtags ?? [],
    target_count: niche.target_count ?? 10,
    min_followers: niche.min_followers ?? 1000,
    max_followers: niche.max_followers ?? '',
    scan_days: niche.scan_days ?? [1, 4],
    scan_hour: niche.scan_hour ?? 9,
    timezone: niche.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Qatar'),
    posts_per_scan: niche.posts_per_scan ?? 30,
    outlier_threshold: Number(niche.outlier_threshold ?? 3),
    source_account_id: niche.source_account_id ?? '',
    active: niche.active ?? true,
    platform: (niche.platform ?? 'instagram') as 'instagram' | 'tiktok' | 'youtube',
    usernames: '',
    discover: true,
  }));
  const set = (k: string, v: any) => setF((x) => ({ ...x, [k]: v }));
  const unifiedAccounts = accounts.filter((a: any) => a.api_host === 'facebook');
  const save = useMutation({
    mutationFn: () => {
      const body: any = {
        name: f.name,
        keywords: f.keywords,
        hashtags: f.hashtags,
        target_count: Number(f.target_count),
        min_followers: Number(f.min_followers),
        max_followers: f.max_followers === '' ? null : Number(f.max_followers),
        scan_days: f.scan_days,
        scan_hour: Number(f.scan_hour),
        timezone: f.timezone,
        posts_per_scan: Number(f.posts_per_scan),
        outlier_threshold: Number(f.outlier_threshold),
        source_account_id: f.source_account_id || null,
        active: f.active,
      };
      if (f.platform !== 'instagram') body.source_account_id = null;
      if (isNew) return api.post('/competitors/niches', { ...body, platform: f.platform, usernames: f.usernames, discover: f.discover });
      return api.patch(`/competitors/niches/${niche.id}`, body);
    },
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['niches'] });
      toast.ok(isNew ? 'Niche created' : 'Saved');
      onSaved(r.id);
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const noApify = apify.data && (!apify.data.has_token || !apify.data.useForDiscovery);
  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={isNew ? 'New niche' : `Edit ${niche.name}`}
      footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={!f.name.trim() || !f.scan_days.length || save.isPending} onClick={() => save.mutate()}>{isNew ? 'Create' : 'Save'}</button></>}
    >
      {isNew && (
        <Field label="Platform" hint={f.platform === 'tiktok' ? 'TikTok has no official API for other people\'s pages, so TikTok pages are found and read through Apify (Settings > Competitors & Apify).' : f.platform === 'youtube' ? 'YouTube channels are found and read with the official YouTube Data API (connect a channel on the YouTube page, or add an API key in Settings > YouTube app). No Apify. Shorts and long videos are compared with their own median.' : 'Instagram pages are read with Meta\'s official API first, Apify only where needed.'}>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.platform === 'instagram'} onChange={() => set('platform', 'instagram')} /> Instagram</label>
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.platform === 'tiktok'} onChange={() => set('platform', 'tiktok')} /> TikTok</label>
            <label className="flex items-center gap-1.5"><input type="radio" checked={f.platform === 'youtube'} onChange={() => set('platform', 'youtube')} /> YouTube</label>
          </div>
        </Field>
      )}
      <div className="grid sm:grid-cols-2 gap-x-4">
        <Field label="Niche name"><input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="Couples budgeting" autoFocus /></Field>
        <Field label="How many competitor pages" hint="igauto keeps up to this many pages in the niche."><input className="input" type="number" min={1} max={200} value={f.target_count} onChange={(e) => set('target_count', e.target.value)} /></Field>
        <Field label="Search keywords" hint={f.platform === 'youtube' ? 'Used to find channels (YouTube search, 100 searches a day). Default: the niche name.' : 'Used to find pages (Apify profile search). Default: the niche name.'}><TagInput value={f.keywords} onChange={(v) => set('keywords', v)} placeholder="budget for couples" /></Field>
        <Field label="Hashtags" hint="Authors of recent posts under these become candidates."><TagInput value={f.hashtags} onChange={(v) => set('hashtags', v.map((h) => h.replace(/^#/, '')))} placeholder="couplesmoney" /></Field>
        <Field label={f.platform === 'youtube' ? 'Min subscribers' : 'Min followers'}><input className="input" type="number" min={0} value={f.min_followers} onChange={(e) => set('min_followers', e.target.value)} /></Field>
        <Field label="Max followers (optional)"><input className="input" type="number" min={0} value={f.max_followers} onChange={(e) => set('max_followers', e.target.value)} placeholder="No limit" /></Field>
      </div>
      <Field label="Scan days">
        <div className="flex flex-wrap gap-1.5">
          {DAYS.map((d, i) => {
            const on = f.scan_days.includes(i);
            return (
              <button type="button" key={d} className={`btn btn-sm ${on ? 'bg-ink text-white' : 'btn-outline'}`} onClick={() => set('scan_days', on ? f.scan_days.filter((x: number) => x !== i) : [...f.scan_days, i].sort())}>{d}</button>
            );
          })}
        </div>
      </Field>
      <div className="grid sm:grid-cols-3 gap-x-4">
        <Field label="Scan time">
          <select className="input" value={f.scan_hour} onChange={(e) => set('scan_hour', e.target.value)}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
          </select>
        </Field>
        <Field label="Time zone"><input className="input" value={f.timezone} onChange={(e) => set('timezone', e.target.value)} placeholder="Asia/Qatar" /></Field>
        <Field label="Posts read per page" hint="5 to 100."><input className="input" type="number" min={5} max={100} value={f.posts_per_scan} onChange={(e) => set('posts_per_scan', e.target.value)} /></Field>
        <Field label="Outlier at (x median)" hint="3 means 3 times the page's usual views or likes + comments."><input className="input" type="number" step="0.5" min={1.2} max={100} value={f.outlier_threshold} onChange={(e) => set('outlier_threshold', e.target.value)} /></Field>
        {f.platform === 'instagram' && <Field label="Account for Meta's API" hint="Must be connected with Unified login.">
          <select className="input" value={f.source_account_id} onChange={(e) => set('source_account_id', e.target.value)}>
            <option value="">Any connected account</option>
            {unifiedAccounts.map((a: any) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        </Field>}
        <div className="pt-6"><Toggle checked={f.active} onChange={(v) => set('active', v)} label="Scan on schedule" /></div>
      </div>
      {!unifiedAccounts.length && <p className="text-xs text-warn mb-3">None of your connected accounts uses Unified login, so every page would be read through Apify. Connect an account with Unified login to use Meta's free official API.</p>}
      {isNew && (
        <>
          <Field label="Competitors you already know (optional)" hint="Usernames or profile links. Free to add.">
            <textarea className="input min-h-20 font-mono text-xs" value={f.usernames} onChange={(e) => set('usernames', e.target.value)} placeholder={'@page_one, @page_two'} />
          </Field>
          <Toggle checked={f.discover} onChange={(v) => set('discover', v)} label="Find the rest of the pages now (Apify)" />
          {noApify && f.discover && <p className="text-xs text-warn mt-2">Apify is not set up or discovery is off, so only the usernames above are used. <Link className="underline" to="/settings?tab=competitors">Set up Apify</Link></p>}
        </>
      )}
    </Modal>
  );
}
