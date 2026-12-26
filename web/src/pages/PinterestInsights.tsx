import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TrendingUp, Search, Sparkles, Bookmark, RefreshCw, Trash2, ArrowUp, ArrowDown, Minus, ExternalLink, BarChart3, Pause, Play } from 'lucide-react';
import { api, fmtDate, qs, timeAgo } from '../lib/api';
import { Badge, Empty, Field, Loading, Spinner, useToast } from '../components/ui';
import type { usePinAccounts } from './Pinterest';
import { AccountPicker, Stat } from './Pinterest';

type Accs = ReturnType<typeof usePinAccounts>;

const label = (s: string) => s.replace(/_/g, ' ').replace(/\band\b/g, '&').replace(/^./, (c) => c.toUpperCase());
const REGION_NAMES: Record<string, string> = {
  US: 'United States', CA: 'Canada', 'GB+IE': 'UK & Ireland', 'AU+NZ': 'Australia & New Zealand', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy',
  'DE+AT+CH': 'Germany, Austria, Switzerland', 'AE+KW+QA+OM+BH+EG+IQ+DZ': 'Gulf & Arab markets', BR: 'Brazil', MX: 'Mexico',
};
const TYPE_HELP: Record<string, string> = {
  growing: 'Growing: fastest rising searches',
  monthly: 'Monthly: most searched this month',
  yearly: 'Yearly: most searched this year',
  seasonal: 'Seasonal: coming back around now',
};

export function Sparkline({ points, width = 110, height = 28, invert }: { points: number[]; width?: number; height?: number; invert?: boolean }) {
  if (points.length < 2) return <span className="text-xs text-muted">—</span>;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const xy = points.map((v, i) => {
    const x = (i / (points.length - 1)) * (width - 2) + 1;
    const n = (v - min) / span;
    const y = invert ? n * (height - 4) + 2 : (1 - n) * (height - 4) + 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden>
      <polyline points={xy.join(' ')} fill="none" stroke="var(--color-accent)" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function Growth({ v }: { v: number | null | undefined }) {
  if (v == null) return <span className="text-muted">—</span>;
  const s = v > 10000 ? '>10,000%' : `${v > 0 ? '+' : ''}${v.toLocaleString()}%`;
  return <span className={v > 0 ? 'text-ok' : v < 0 ? 'text-bad' : 'text-muted'}>{s}</span>;
}

function MultiPick({ options, value, onChange, fmt = label }: { options: readonly string[]; value: string[]; onChange: (v: string[]) => void; fmt?: (s: string) => string }) {
  return (
    <div className="flex flex-wrap gap-1">
      {options.map((o) => {
        const on = value.includes(o);
        return (
          <button key={o} type="button" className={`chip border ${on ? 'bg-ink text-white border-ink' : 'bg-white border-line text-muted hover:text-ink'}`} onClick={() => onChange(on ? value.filter((x) => x !== o) : [...value, o])}>
            {fmt(o)}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- research

export function TrendsTab({ accs, onWrite, onTracked }: { accs: Accs; onWrite: (k: string) => void; onTracked: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const opts = useQuery({ queryKey: ['pin-trend-options'], queryFn: () => api.get('/pinterest/trends/options') });
  const [acc, setAcc] = useState(accs.accountId);
  useEffect(() => { if (!acc && accs.accountId) setAcc(accs.accountId); }, [accs.accountId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [region, setRegion] = useState('US');
  const [type, setType] = useState('growing');
  const [interests, setInterests] = useState<string[]>([]);
  const [ages, setAges] = useState<string[]>([]);
  const [genders, setGenders] = useState<string[]>([]);
  const [words, setWords] = useState('');
  const [limit, setLimit] = useState(50);
  const [sort, setSort] = useState<'rank' | 'wow' | 'mom' | 'yoy'>('rank');
  const query = () => ({
    account_id: acc || null, region, trend_type: type, interests, ages, genders, limit,
    include_keywords: words.split(',').map((w) => w.trim()).filter(Boolean),
  });
  const search = useMutation({ mutationFn: () => api.post('/pinterest/trends/search', query()), onError: (e: Error) => toast.error(e.message) });
  const featuredRegion = ['US', 'GB+IE', 'CA'].includes(region) ? region : 'US';
  const [showFeatured, setShowFeatured] = useState(false);
  const featured = useQuery({
    queryKey: ['pin-featured', acc, featuredRegion],
    queryFn: () => api.post('/pinterest/trends/featured', { account_id: acc || null, region: featuredRegion, interest: 'ALL' }),
    enabled: showFeatured && !!acc,
    retry: false,
  });
  const track = useMutation({
    mutationFn: () => api.post('/pinterest/trends/trackers', {
      ...query(),
      name: `${REGION_NAMES[region] ?? region} · ${label(type)}${interests.length ? ' · ' + interests.map(label).join(', ') : ''}`.slice(0, 120),
      max_results: limit,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['pin-trackers'] }); toast.ok('Tracker saved. It captures this list every day.'); onTracked(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const rows = useMemo(() => {
    const k = [...(search.data?.keywords ?? [])];
    if (sort === 'wow') k.sort((a, b) => (b.pct_growth_wow ?? -1e9) - (a.pct_growth_wow ?? -1e9));
    if (sort === 'mom') k.sort((a, b) => (b.pct_growth_mom ?? -1e9) - (a.pct_growth_mom ?? -1e9));
    if (sort === 'yoy') k.sort((a, b) => (b.pct_growth_yoy ?? -1e9) - (a.pct_growth_yoy ?? -1e9));
    return k;
  }, [search.data, sort]);
  if (!accs.isLoading && !accs.accounts.length) return <Empty icon={<TrendingUp size={18} />} title="Connect a Pinterest account first">Trends come from Pinterest's official API and need a connected account.</Empty>;
  if (opts.isLoading) return <Loading />;
  const o = opts.data;
  return (
    <div className="grid xl:grid-cols-4 gap-5">
      <form className="card p-4 xl:col-span-1 self-start" onSubmit={(e) => { e.preventDefault(); search.mutate(); }}>
        <div className="font-semibold mb-3">Find trending searches</div>
        {accs.accounts.length > 1 && <Field label="Using account"><AccountPicker accounts={accs.accounts} value={acc} onChange={setAcc} /></Field>}
        <Field label="Region">
          <select className="input" value={region} onChange={(e) => setRegion(e.target.value)}>
            {o.regions.map((r: string) => <option key={r} value={r}>{REGION_NAMES[r] ? `${REGION_NAMES[r]} (${r})` : r}</option>)}
          </select>
        </Field>
        <Field label="Trend type" hint={TYPE_HELP[type]}>
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
            {o.trend_types.map((t: string) => <option key={t} value={t}>{label(t)}</option>)}
          </select>
        </Field>
        <Field label="Interests"><MultiPick options={o.interests} value={interests} onChange={setInterests} /></Field>
        <Field label="Ages"><MultiPick options={o.ages} value={ages} onChange={setAges} fmt={(s) => s} /></Field>
        <Field label="Gender"><MultiPick options={o.genders} value={genders} onChange={setGenders} /></Field>
        <Field label="Only keywords containing" hint="Comma separated, e.g. budget, saving">
          <input className="input" value={words} onChange={(e) => setWords(e.target.value)} />
        </Field>
        <Field label="How many"><input type="number" className="input" min={1} max={50} value={limit} onChange={(e) => setLimit(Math.min(50, Math.max(1, Number(e.target.value) || 50)))} /></Field>
        <button className="btn-accent w-full" disabled={search.isPending || !acc}>{search.isPending ? <Spinner /> : <><Search size={14} /> Search Pinterest Trends</>}</button>
        <button type="button" className="btn-outline w-full mt-2" onClick={() => track.mutate()} disabled={track.isPending || !acc}><Bookmark size={14} /> Track this daily</button>
        <p className="text-[11px] text-muted mt-2">Pinterest gives today's list only. A tracker saves it every day so you can see keywords rise over time.</p>
      </form>
      <div className="xl:col-span-3 space-y-5">
        {!search.data ? (
          <Empty icon={<TrendingUp size={18} />} title="Search to see what people look for on Pinterest">Pick a region and trend type, add interests if you like, then search.</Empty>
        ) : (
          <div className="card overflow-x-auto">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-line">
              <div className="text-sm"><b>{rows.length}</b> keywords · {REGION_NAMES[search.data.region] ?? search.data.region} · {label(search.data.trend_type)} · {search.data.date}</div>
              <div className="flex items-center gap-1 text-xs">Sort:
                {(['rank', 'wow', 'mom', 'yoy'] as const).map((s) => (
                  <button key={s} className={`btn-sm ${sort === s ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setSort(s)}>{s === 'rank' ? 'Rank' : s === 'wow' ? 'Week' : s === 'mom' ? 'Month' : 'Year'}</button>
                ))}
              </div>
            </div>
            <table className="w-full">
              <thead><tr><th className="th">#</th><th className="th">Keyword</th><th className="th">Week</th><th className="th">Month</th><th className="th">Year</th><th className="th">Past year (weekly)</th><th className="th" /></tr></thead>
              <tbody>
                {rows.map((k: any) => (
                  <tr key={k.keyword}>
                    <td className="td text-muted text-xs">{k.rank}</td>
                    <td className="td font-medium">{k.keyword}</td>
                    <td className="td text-xs"><Growth v={k.pct_growth_wow} /></td>
                    <td className="td text-xs"><Growth v={k.pct_growth_mom} /></td>
                    <td className="td text-xs"><Growth v={k.pct_growth_yoy} /></td>
                    <td className="td"><Sparkline points={k.time_series.map((p: any) => p.value)} /></td>
                    <td className="td text-right whitespace-nowrap">
                      <button className="btn-outline btn-sm" onClick={() => onWrite(k.keyword)}><Sparkles size={12} /> Write Pin</button>
                      <a className="btn-ghost btn-sm" href={`https://trends.pinterest.com/search/?q=${encodeURIComponent(k.keyword)}`} target="_blank" rel="noreferrer" title="Open in Pinterest Trends"><ExternalLink size={12} /></a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="card p-4">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-semibold">Featured trend topics</div>
              <div className="text-xs text-muted">Pinterest's own picks for {REGION_NAMES[featuredRegion]} (only US, UK & Ireland and Canada).</div>
            </div>
            <button className="btn-outline btn-sm" onClick={() => setShowFeatured(true)} disabled={showFeatured && featured.isFetching}>{featured.isFetching ? <Spinner /> : showFeatured ? 'Loaded' : 'Show'}</button>
          </div>
          {featured.error && <div className="text-xs text-bad mt-2">{(featured.error as Error).message}</div>}
          {featured.data && (
            <div className="grid md:grid-cols-2 gap-3 mt-3">
              {featured.data.flatMap((g: any) => g.topics).map((t: any) => (
                <div key={t.id + t.title} className="border border-line rounded-lg p-3">
                  <div className="flex gap-2">
                    {t.images[0] && <img src={t.images[0]} alt="" className="w-12 h-16 object-cover rounded" />}
                    <div className="min-w-0">
                      <div className="font-medium text-sm">{t.title} {t.percent_growth_mom != null && <span className="text-xs"><Growth v={t.percent_growth_mom} /> month</span>}</div>
                      <div className="text-xs text-muted line-clamp-2">{t.description}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1 mt-2">
                    {t.related_searches.slice(0, 8).map((s: string) => (
                      <button key={s} className="chip bg-accent-soft text-accent-2" onClick={() => onWrite(s)} title="Write a Pin for this search">{s}</button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- tracker

function Movement({ k }: { k: any }) {
  if (k.movement === 'new') return <Badge tone="accent">new</Badge>;
  if (k.movement === 'up') return <span className="text-ok text-xs inline-flex items-center"><ArrowUp size={12} />{k.rank_change}</span>;
  if (k.movement === 'down') return <span className="text-bad text-xs inline-flex items-center"><ArrowDown size={12} />{-k.rank_change}</span>;
  if (k.movement === 'same') return <span className="text-muted text-xs"><Minus size={12} /></span>;
  if (k.movement === 'back') return <Badge tone="blue">back</Badge>;
  return <span className="text-muted text-xs">—</span>;
}

export function TrackerTab({ accs, onWrite }: { accs: Accs; onWrite: (k: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const trackers = useQuery({ queryKey: ['pin-trackers'], queryFn: () => api.get<any[]>('/pinterest/trends/trackers'), refetchInterval: 15_000 });
  const [sel, setSel] = useState('');
  const [filter, setFilter] = useState<'all' | 'new' | 'climbing' | 'rising'>('all');
  const current = trackers.data?.find((t) => t.id === sel) ?? trackers.data?.[0];
  const kws = useQuery({
    queryKey: ['pin-tracker-kw', current?.id, filter],
    queryFn: () => api.get(`/pinterest/trends/trackers/${current!.id}/keywords${qs({ filter })}`),
    enabled: !!current,
  });
  const inv = () => { qc.invalidateQueries({ queryKey: ['pin-trackers'] }); qc.invalidateQueries({ queryKey: ['pin-tracker-kw'] }); };
  const capture = useMutation({ mutationFn: (id: string) => api.post(`/pinterest/trends/trackers/${id}/capture`), onSuccess: () => { toast.ok('Capturing now…'); setTimeout(inv, 3000); }, onError: (e: Error) => toast.error(e.message) });
  const patch = useMutation({ mutationFn: ({ id, b }: { id: string; b: any }) => api.patch(`/pinterest/trends/trackers/${id}`, b), onSuccess: inv, onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/pinterest/trends/trackers/${id}`), onSuccess: () => { setSel(''); inv(); }, onError: (e: Error) => toast.error(e.message) });
  if (trackers.isLoading) return <Loading />;
  if (!trackers.data?.length) {
    return <Empty icon={<Bookmark size={18} />} title="No keyword trackers yet">Open Trend research, set your filters and press "Track this daily". igauto then saves Pinterest's list every day, so you can see which keywords rise, drop or are new.</Empty>;
  }
  const d: any = kws.data;
  return (
    <div className="grid xl:grid-cols-4 gap-5">
      <div className="space-y-2 xl:col-span-1">
        {trackers.data.map((t) => (
          <button key={t.id} onClick={() => setSel(t.id)} className={`card p-3 w-full text-left ${current?.id === t.id ? 'border-accent ring-2 ring-accent/20' : ''}`}>
            <div className="font-medium text-sm">{t.name}</div>
            <div className="text-xs text-muted">{t.region} · {label(t.trend_type)} · {t.days_captured} day{t.days_captured === 1 ? '' : 's'} saved</div>
            <div className="text-[11px] text-muted mt-1">
              {t.active ? <>Next capture {fmtDate(t.next_run_at)}</> : 'Paused'}
              {t.last_status === 'failed' && <span className="text-bad"> · last capture failed</span>}
            </div>
          </button>
        ))}
      </div>
      {current && (
        <div className="xl:col-span-3">
          <div className="card p-4 mb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold">{current.name}</div>
                <div className="text-xs text-muted">
                  {current.interests.length ? current.interests.map(label).join(', ') : 'All interests'}
                  {current.ages.length ? ` · ages ${current.ages.join(', ')}` : ''}{current.include_keywords.length ? ` · containing ${current.include_keywords.join(', ')}` : ''}
                  {' · '}via @{current.account_username ?? '—'} · captured daily at {String(current.capture_hour).padStart(2, '0')}:00 {current.timezone}
                </div>
                {current.last_error && <div className="text-xs text-bad mt-1">{current.last_error}</div>}
              </div>
              <div className="flex gap-1">
                <button className="btn-outline btn-sm" onClick={() => capture.mutate(current.id)} disabled={capture.isPending}><RefreshCw size={12} /> Capture now</button>
                <button className="btn-ghost btn-sm" onClick={() => patch.mutate({ id: current.id, b: { active: !current.active } })} title={current.active ? 'Pause' : 'Resume'}>{current.active ? <Pause size={12} /> : <Play size={12} />}</button>
                <select className="input w-auto text-xs py-1" value={current.capture_hour} onChange={(e) => patch.mutate({ id: current.id, b: { capture_hour: Number(e.target.value) } })} aria-label="Capture hour">
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                </select>
                <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Delete this tracker and its history?') && del.mutate(current.id)}><Trash2 size={12} /></button>
              </div>
            </div>
          </div>
          <div className="flex gap-1 mb-3 text-xs">
            {([['all', 'All'], ['new', 'New today'], ['climbing', 'Climbing'], ['rising', 'Fastest search growth']] as const).map(([id, l]) => (
              <button key={id} className={`btn-sm ${filter === id ? 'btn-primary' : 'btn-outline'}`} onClick={() => setFilter(id)}>{l}</button>
            ))}
          </div>
          {kws.isLoading ? <Loading /> : !d?.latest ? (
            <Empty title="No capture yet">The first capture runs a few seconds after you create a tracker. Press "Capture now" if it does not show up.</Empty>
          ) : (
            <>
              <div className="text-xs text-muted mb-2">Latest list {d.latest}{d.previous ? `, compared with ${d.previous}` : ' (first day: movement shows from tomorrow)'} · {d.captures} day{d.captures === 1 ? '' : 's'} of history</div>
              <div className="card overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className="th">#</th><th className="th">Keyword</th><th className="th">Move</th><th className="th">Week</th><th className="th">Month</th><th className="th">Days in list</th><th className="th">Rank history</th><th className="th">Search interest</th><th className="th" /></tr></thead>
                  <tbody>
                    {d.keywords.map((k: any) => (
                      <tr key={k.keyword}>
                        <td className="td text-xs text-muted">{k.rank}</td>
                        <td className="td font-medium">{k.keyword}<div className="text-[11px] text-muted font-normal">first seen {k.first_seen}</div></td>
                        <td className="td"><Movement k={k} /></td>
                        <td className="td text-xs"><Growth v={k.pct_growth_wow} /></td>
                        <td className="td text-xs"><Growth v={k.pct_growth_mom} /></td>
                        <td className="td text-xs">{k.days_in_list}</td>
                        <td className="td"><Sparkline points={k.rank_history.map((r: any) => r.rank)} invert width={80} /></td>
                        <td className="td"><Sparkline points={(k.time_series ?? []).map((p: any) => p.value)} width={90} /></td>
                        <td className="td text-right"><button className="btn-outline btn-sm" onClick={() => onWrite(k.keyword)}><Sparkles size={12} /> Write Pin</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!!d.dropped?.length && filter === 'all' && (
                <div className="text-xs text-muted mt-3">Dropped out since {d.previous}: {d.dropped.map((x: any) => `${x.keyword} (was #${x.last_rank})`).join(', ')}</div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- analytics

function Delta({ now, before }: { now: number; before: number }) {
  if (!before) return null;
  const pct = Math.round(((now - before) / before) * 100);
  return <span className={pct >= 0 ? 'text-ok' : 'text-bad'}>{pct >= 0 ? '+' : ''}{pct}% vs previous</span>;
}

function DailyChart({ daily }: { daily: any[] }) {
  const w = 720, h = 160, pad = 28;
  if (!daily.length) return <div className="text-sm text-muted p-6">No daily numbers yet.</div>;
  const max = Math.max(1, ...daily.map((d) => Number(d.impressions)));
  const x = (i: number) => pad + (i / Math.max(1, daily.length - 1)) * (w - pad * 2);
  const y = (v: number) => h - pad - (v / max) * (h - pad * 2);
  const line = (key: string, scale = 1) => daily.map((d, i) => `${x(i).toFixed(1)},${y(Number(d[key]) * scale).toFixed(1)}`).join(' ');
  const saveMax = Math.max(1, ...daily.map((d) => Number(d.saves)));
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-auto" role="img" aria-label="Impressions and saves per day">
      <line x1={pad} x2={w - pad} y1={h - pad} y2={h - pad} stroke="var(--color-line)" />
      <polyline points={line('impressions')} fill="none" stroke="var(--color-accent)" strokeWidth="2" />
      <polyline points={line('saves', max / saveMax)} fill="none" stroke="#2563eb" strokeWidth="1.5" strokeDasharray="4 3" />
      <text x={pad} y={14} fontSize="11" fill="var(--color-muted)">Impressions (max {max.toLocaleString()})</text>
      <text x={w - pad} y={14} fontSize="11" fill="#2563eb" textAnchor="end">Saves (max {saveMax.toLocaleString()})</text>
      <text x={pad} y={h - 8} fontSize="10" fill="var(--color-muted)">{daily[0].date}</text>
      <text x={w - pad} y={h - 8} fontSize="10" fill="var(--color-muted)" textAnchor="end">{daily[daily.length - 1].date}</text>
    </svg>
  );
}

export function AnalyticsTab({ accs }: { accs: Accs }) {
  const toast = useToast();
  const qc = useQueryClient();
  const live = accs.accounts.filter((a) => a.env === 'production');
  const [acc, setAcc] = useState('');
  const [days, setDays] = useState(30);
  const data = useQuery({ queryKey: ['pin-analytics', acc, days], queryFn: () => api.get(`/pinterest/analytics${qs({ account_id: acc, days })}`), enabled: live.length > 0 });
  const refresh = useMutation({
    mutationFn: async () => {
      for (const a of acc ? live.filter((x) => x.id === acc) : live) await api.post(`/pinterest/accounts/${a.id}/analytics/refresh`);
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['pin-analytics'] }); qc.invalidateQueries({ queryKey: ['pins'] }); toast.ok('Numbers updated'); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (!live.length) {
    return <Empty icon={<BarChart3 size={18} />} title="No live Pinterest account">Analytics come from a connected live (not sandbox) Pinterest business account.</Empty>;
  }
  if (data.isLoading) return <Loading />;
  const a: any = data.data;
  const t = a.totals;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <AccountPicker accounts={live} value={acc} onChange={setAcc} allowAll />
        <select className="input w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 30, 90, 180, 365].map((d) => <option key={d} value={d}>Last {d} days</option>)}
        </select>
        <button className="btn-outline" onClick={() => refresh.mutate()} disabled={refresh.isPending}>{refresh.isPending ? <Spinner /> : <RefreshCw size={14} />} Refresh from Pinterest</button>
        <span className="text-xs text-muted">{a.last_synced_at ? `Updated ${timeAgo(a.last_synced_at)}. igauto updates once a day.` : 'Not loaded yet: press Refresh.'}</span>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-5">
        <Stat label="Impressions" value={t.impressions.toLocaleString()} sub={<Delta now={t.impressions} before={a.previous.impressions} />} />
        <Stat label="Saves" value={t.saves.toLocaleString()} sub={t.save_rate != null ? `${t.save_rate}% save rate` : undefined} />
        <Stat label="Pin clicks" value={t.pin_clicks.toLocaleString()} />
        <Stat label="Outbound clicks" value={t.outbound_clicks.toLocaleString()} sub={<Delta now={t.outbound_clicks} before={a.previous.outbound_clicks} />} />
        <Stat label="Engagement rate" value={t.engagement_rate != null ? `${t.engagement_rate}%` : '—'} sub={`${t.engagements.toLocaleString()} engagements`} />
      </div>
      <div className="card p-4 mb-5"><DailyChart daily={a.daily} /></div>
      <div className="grid xl:grid-cols-2 gap-5">
        <div className="card overflow-x-auto">
          <div className="px-4 py-3 border-b border-line font-semibold text-sm">Top Pins <span className="text-xs text-muted font-normal">(last {a.pin_stats_period_days} days)</span></div>
          <table className="w-full">
            <thead><tr><th className="th">Pin</th><th className="th">Views</th><th className="th">Saves</th><th className="th">Clicks</th></tr></thead>
            <tbody>
              {a.top_pins.slice(0, 15).map((p: any) => (
                <tr key={p.pin_id}>
                  <td className="td">
                    <a className="flex items-center gap-2 hover:underline" href={`https://www.pinterest.com/pin/${p.pin_id}/`} target="_blank" rel="noreferrer">
                      {p.image_url ? <img src={p.image_url} alt="" className="w-8 h-10 rounded object-cover" /> : <div className="w-8 h-10 rounded bg-line" />}
                      <span className="text-xs truncate max-w-[220px]">{p.title || p.description || 'Untitled Pin'}<div className="text-muted">{p.board_name}</div></span>
                    </a>
                  </td>
                  <td className="td text-xs">{p.impressions.toLocaleString()}</td>
                  <td className="td text-xs">{p.saves}</td>
                  <td className="td text-xs">{p.outbound_clicks} out · {p.pin_clicks} Pin</td>
                </tr>
              ))}
              {!a.top_pins.length && <tr><td className="td text-muted text-sm" colSpan={4}>No Pin numbers yet.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="card overflow-x-auto">
          <div className="px-4 py-3 border-b border-line font-semibold text-sm">Boards <span className="text-xs text-muted font-normal">(sum of their Pins, last {a.pin_stats_period_days} days)</span></div>
          <table className="w-full">
            <thead><tr><th className="th">Board</th><th className="th">Views</th><th className="th">Saves</th><th className="th">Clicks</th><th className="th">Followers</th></tr></thead>
            <tbody>
              {a.boards.map((b: any) => (
                <tr key={b.board_id + b.account_username}>
                  <td className="td text-sm">{b.name}<div className="text-[11px] text-muted">{b.pin_count ?? 0} Pins</div></td>
                  <td className="td text-xs">{b.impressions.toLocaleString()}</td>
                  <td className="td text-xs">{b.saves}</td>
                  <td className="td text-xs">{b.outbound_clicks}</td>
                  <td className="td text-xs">{b.follower_count ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {!!a.published_from_igauto.length && (
        <div className="card overflow-x-auto mt-5">
          <div className="px-4 py-3 border-b border-line font-semibold text-sm">Pins published from igauto</div>
          <table className="w-full">
            <thead><tr><th className="th">Pin</th><th className="th">Keywords</th><th className="th">Published</th><th className="th">Views</th><th className="th">Saves</th><th className="th">Outbound</th></tr></thead>
            <tbody>
              {a.published_from_igauto.map((p: any) => (
                <tr key={p.id}>
                  <td className="td text-sm">{p.pin_url ? <a className="hover:underline" href={p.pin_url} target="_blank" rel="noreferrer">{p.title || 'Untitled'}</a> : p.title}<div className="text-[11px] text-muted">{p.board_name}</div></td>
                  <td className="td text-xs">{(p.keywords ?? []).join(', ') || '—'}</td>
                  <td className="td text-xs">{fmtDate(p.published_at)}</td>
                  <td className="td text-xs">{p.impressions.toLocaleString()}</td>
                  <td className="td text-xs">{p.saves}</td>
                  <td className="td text-xs">{p.outbound_clicks}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Small Pinterest summary for the main Analytics page, next to the Instagram numbers. */
export function PinterestSummaryCard({ days }: { days: number }) {
  const accounts = useQuery({ queryKey: ['pin-accounts'], queryFn: () => api.get<any[]>('/pinterest/accounts') });
  const live = (accounts.data ?? []).filter((a) => a.env === 'production');
  const data = useQuery({ queryKey: ['pin-analytics', '', days], queryFn: () => api.get(`/pinterest/analytics${qs({ days })}`), enabled: live.length > 0 });
  if (!live.length || !data.data) return null;
  const t = (data.data as any).totals;
  return (
    <div className="card p-4 mb-5">
      <div className="flex items-center justify-between mb-3">
        <div className="font-semibold text-sm">Pinterest <span className="text-xs text-muted font-normal">last {days} days · {live.map((a) => '@' + a.username).join(', ')}</span></div>
        <a href="/pinterest?tab=analytics" className="text-xs text-accent-2 hover:underline">Open Pinterest analytics</a>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
        <div><div className="text-xs text-muted">Impressions</div><div className="text-lg font-semibold">{t.impressions.toLocaleString()}</div></div>
        <div><div className="text-xs text-muted">Saves</div><div className="text-lg font-semibold">{t.saves.toLocaleString()}</div></div>
        <div><div className="text-xs text-muted">Pin clicks</div><div className="text-lg font-semibold">{t.pin_clicks.toLocaleString()}</div></div>
        <div><div className="text-xs text-muted">Outbound clicks</div><div className="text-lg font-semibold">{t.outbound_clicks.toLocaleString()}</div></div>
      </div>
    </div>
  );
}
