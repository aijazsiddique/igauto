import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { api, qs } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, Empty, Loading, Modal, PageHeader, Tabs, Toggle, useToast } from '../components/ui';
import { BarList } from './InstagramInsights';

const fmt = (n: number | null | undefined, d = 0) => (n == null ? '–' : Number(n).toLocaleString(undefined, { maximumFractionDigits: d }));
const pct = (n: number | null | undefined) => (n == null ? '–' : `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`);
const secs = (n: number | null | undefined) => (n == null ? '–' : `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 1 })}s`);

const METRIC_LABELS: Record<string, string> = {
  views: 'Views',
  reach: 'Accounts reached',
  likes: 'Likes',
  comments: 'Comments',
  shares: 'Shares',
  saved: 'Saves',
  reposts: 'Reposts',
  total_interactions: 'Interactions',
  ig_reels_avg_watch_time: 'Average watch time',
  ig_reels_video_view_total_time: 'Total watch time',
  reels_skip_rate: 'Skip rate (first 3s)',
  follows: 'Follows',
  profile_visits: 'Profile visits',
  profile_activity: 'Profile actions',
  replies: 'Replies',
  link_clicks: 'Link taps',
  navigation: 'Story navigation',
  crossposted_views: 'Views on Instagram + Facebook',
  facebook_views: 'Facebook views',
  total_views: 'Views incl. ads',
  total_likes: 'Likes incl. ads',
  total_comments: 'Comments incl. ads',
};

function metricValue(k: string, v: number | null) {
  if (v == null) return '–';
  if (k === 'ig_reels_avg_watch_time') return secs(v / 1000);
  if (k === 'ig_reels_video_view_total_time') return v >= 3600_000 ? `${fmt(v / 3600_000, 1)} h` : `${fmt(v / 60_000, 1)} min`;
  if (k === 'reels_skip_rate') return pct(v);
  return fmt(v);
}

const DERIVED: { key: string; label: string; f: (v: number | null) => string; hint: string }[] = [
  { key: 'hold_rate_percent', label: 'Hold rate', f: pct, hint: '100% minus skip rate' },
  { key: 'like_rate_percent', label: 'Like rate', f: pct, hint: 'likes ÷ views' },
  { key: 'share_rate_percent', label: 'Share rate', f: pct, hint: 'shares ÷ views' },
  { key: 'save_rate_percent', label: 'Save rate', f: pct, hint: 'saves ÷ views' },
  { key: 'comment_rate_percent', label: 'Comment rate', f: pct, hint: 'comments ÷ views' },
  { key: 'repost_rate_percent', label: 'Repost rate', f: pct, hint: 'reposts ÷ views' },
  { key: 'interaction_rate_percent', label: 'Interaction rate', f: pct, hint: 'interactions ÷ views' },
  { key: 'engagement_rate_by_reach_percent', label: 'Engagement rate', f: pct, hint: 'interactions ÷ accounts reached' },
  { key: 'like_rate_by_reach_percent', label: 'Like rate by reach', f: pct, hint: 'likes ÷ accounts reached' },
  { key: 'share_rate_by_reach_percent', label: 'Share rate by reach', f: pct, hint: 'shares ÷ accounts reached' },
  { key: 'follows_per_1000_views', label: 'Follows per 1,000 views', f: (v) => fmt(v, 2), hint: 'follows ÷ views × 1000' },
  { key: 'follow_rate_by_reach_percent', label: 'Follow rate', f: pct, hint: 'follows ÷ accounts reached' },
  { key: 'profile_visit_rate_percent', label: 'Profile visit rate', f: pct, hint: 'profile visits ÷ views' },
  { key: 'views_per_account_reached', label: 'Views per account', f: (v) => fmt(v, 2), hint: 'views ÷ accounts reached (rewatches)' },
  { key: 'avg_views_per_hour_since_posted', label: 'Avg views per hour', f: (v) => fmt(v, 1), hint: 'views ÷ hours since posting' },
  { key: 'total_watch_time_hours', label: 'Watch time (hours)', f: (v) => fmt(v, 2), hint: 'total watch time' },
];

function ageLabel(h: number) {
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** Cumulative views over hours since posting */
function ViewsChart({ points }: { points: any[] }) {
  const pts = points.filter((p) => p.age_hours != null && p.views != null);
  if (pts.length < 2) return <p className="text-xs text-muted">The chart appears after the second snapshot (igauto takes one every hour for the first 48 hours).</p>;
  const W = 600, H = 160, P = 28;
  const maxX = Math.max(...pts.map((p) => p.age_hours));
  const minX = Math.min(...pts.map((p) => p.age_hours));
  const maxY = Math.max(1, ...pts.map((p) => p.views));
  const x = (v: number) => P + ((v - minX) / Math.max(0.01, maxX - minX)) * (W - 2 * P);
  const y = (v: number) => H - P - (v / maxY) * (H - 2 * P);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.age_hours).toFixed(1)},${y(p.views).toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-40" role="img" aria-label="Views over time">
      <line x1={P} y1={H - P} x2={W - P} y2={H - P} stroke="#e5e2db" />
      <path d={d} fill="none" stroke="#ff5a36" strokeWidth={2} />
      {pts.map((p) => (
        <circle key={p.captured_at} cx={x(p.age_hours)} cy={y(p.views)} r={2.5} fill="#16161a">
          <title>{`${fmt(p.age_hours, 1)}h after posting: ${fmt(p.views)} views`}</title>
        </circle>
      ))}
      <text x={P} y={H - 8} fontSize="10" fill="#6b6a72">{fmt(minX, 1)}h</text>
      <text x={W - P} y={H - 8} fontSize="10" fill="#6b6a72" textAnchor="end">{fmt(maxX, 1)}h after posting</text>
      <text x={P} y={14} fontSize="10" fill="#6b6a72">{fmt(maxY)} views</text>
    </svg>
  );
}

function PostDetail({ accountId, mediaId, onClose }: { accountId: string; mediaId: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['post-insight', accountId, mediaId], queryFn: () => api.get<any>(`/accounts/${accountId}/media/${mediaId}/insights`), retry: false });
  const [tab, setTab] = useState('metrics');
  const d = q.data;
  return (
    <Modal open onClose={onClose} title="Post insights" wide>
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <p className="text-sm text-bad">{(q.error as Error).message}</p>
      ) : (
        <div className="space-y-4">
          <div className="flex gap-3 items-start">
            {d.media.thumbnail_url && <img src={d.media.thumbnail_url} alt="" className="w-16 h-16 rounded-lg object-cover bg-paper" />}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <Badge tone={d.kind === 'REELS' ? 'accent' : 'gray'}>{d.kind === 'REELS' ? 'Reel' : d.kind === 'STORY' ? 'Story' : 'Post'}</Badge>
                <span className="text-xs text-muted">{d.media.timestamp ? new Date(d.media.timestamp).toLocaleString() : ''}</span>
                {d.media.permalink && <a className="text-xs text-accent inline-flex items-center gap-1" href={d.media.permalink} target="_blank" rel="noreferrer">Open on Instagram <ExternalLink size={12} /></a>}
              </div>
              <p className="text-sm mt-1 line-clamp-2">{d.media.caption}</p>
            </div>
          </div>
          <Tabs tabs={[{ id: 'metrics', label: 'Metrics' }, { id: 'rates', label: 'Rates' }, { id: 'time', label: 'Views over time' }, { id: 'missing', label: 'Not in the API' }]} value={tab} onChange={setTab} />
          {tab === 'metrics' && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {Object.entries(d.metrics as Record<string, number | null>).filter(([, v]) => v != null).map(([k, v]) => (
                  <div key={k} className="border border-line rounded-lg p-3">
                    <div className="text-xs text-muted">{METRIC_LABELS[k] ?? k}</div>
                    <div className="text-lg font-semibold tabular-nums">{metricValue(k, v)}</div>
                  </div>
                ))}
              </div>
              {Object.entries(d.breakdowns ?? {}).map(([k, v]) => (
                <div key={k} className="border border-line rounded-lg p-3">
                  <div className="text-xs font-medium mb-2">{METRIC_LABELS[k] ?? k}</div>
                  <BarList data={v as Record<string, number>} />
                </div>
              ))}
              {Object.keys(d.unavailable ?? {}).length > 0 && (
                <details className="text-[11px] text-muted">
                  <summary className="cursor-pointer">Instagram did not give {Object.keys(d.unavailable).length} metric(s) for this post</summary>
                  <ul className="mt-1 space-y-0.5">
                    {Object.entries(d.unavailable as Record<string, string>).map(([k, v]) => <li key={k}><b>{METRIC_LABELS[k] ?? k}</b>: {v}</li>)}
                  </ul>
                </details>
              )}
              <p className="text-[11px] text-muted">{d.note}</p>
            </div>
          )}
          {tab === 'rates' && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {d.derived.skip_rate_percent != null && (
                <div className="border border-line rounded-lg p-3">
                  <div className="text-xs text-muted">Skip rate</div>
                  <div className="text-lg font-semibold tabular-nums">{pct(d.derived.skip_rate_percent)}</div>
                  <div className="text-[11px] text-muted">from Instagram</div>
                </div>
              )}
              {d.derived.avg_watch_time_seconds != null && (
                <div className="border border-line rounded-lg p-3">
                  <div className="text-xs text-muted">Average watch time</div>
                  <div className="text-lg font-semibold tabular-nums">{secs(d.derived.avg_watch_time_seconds)}</div>
                  <div className="text-[11px] text-muted">from Instagram</div>
                </div>
              )}
              {DERIVED.filter((x) => d.derived[x.key] != null).map((x) => (
                <div key={x.key} className="border border-line rounded-lg p-3">
                  <div className="text-xs text-muted">{x.label}</div>
                  <div className="text-lg font-semibold tabular-nums">{x.f(d.derived[x.key])}</div>
                  <div className="text-[11px] text-muted">{x.hint}</div>
                </div>
              ))}
            </div>
          )}
          {tab === 'time' && <Timeline timeline={d.timeline} />}
          {tab === 'missing' && (
            <div className="space-y-3">
              {(d.not_in_api as any[]).map((n) => (
                <div key={n.metric} className="border border-line rounded-lg p-3 text-sm">
                  <div className="font-medium">{n.metric}</div>
                  <div className="text-muted text-xs mt-0.5">{n.why}</div>
                  <div className="text-xs mt-1"><b>Closest:</b> {n.alternative}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function Timeline({ timeline }: { timeline: any }) {
  if (!timeline) return null;
  const points: any[] = timeline.points ?? [];
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted">
        igauto saves this post's numbers {timeline.schedule.toLowerCase()} Instagram only gives totals, so the history starts when igauto first saw the post
        {timeline.tracking?.since ? ` (${new Date(timeline.tracking.since).toLocaleString()})` : ''}.
      </p>
      <ViewsChart points={points} />
      <div>
        <div className="text-sm font-semibold mb-2">Views after posting</div>
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
          {(timeline.buckets as any[]).map((b) => (
            <div key={b.hours} className="border border-line rounded-lg p-2 text-center">
              <div className="text-[11px] text-muted">{ageLabel(b.hours)}</div>
              <div className="font-semibold tabular-nums text-sm">{b.views != null ? fmt(b.views) : '–'}</div>
              {b.views == null && <div className="text-[10px] text-muted leading-tight">{b.reason}</div>}
            </div>
          ))}
        </div>
      </div>
      {points.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Saved at</th><th className="th text-right">Hours after posting</th><th className="th text-right">Views</th><th className="th text-right">Gained</th><th className="th text-right">Views per hour</th><th className="th text-right">Reach</th><th className="th text-right">Likes</th><th className="th text-right">Shares</th></tr></thead>
            <tbody>
              {[...points].reverse().map((p) => (
                <tr key={p.captured_at}>
                  <td className="td text-xs">{new Date(p.captured_at).toLocaleString()}</td>
                  <td className="td text-right tabular-nums">{fmt(p.age_hours, 1)}</td>
                  <td className="td text-right tabular-nums">{fmt(p.views)}</td>
                  <td className="td text-right tabular-nums">{p.views_gained != null ? `+${fmt(p.views_gained)}` : '–'}</td>
                  <td className="td text-right tabular-nums">{fmt(p.views_per_hour, 1)}</td>
                  <td className="td text-right tabular-nums">{fmt(p.reach)}</td>
                  <td className="td text-right tabular-nums">{fmt(p.likes)}</td>
                  <td className="td text-right tabular-nums">{fmt(p.shares)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function PostInsightsPage() {
  const { accountId, accounts, current } = useAccounts();
  const acc = accountId || accounts[0]?.id;
  const [type, setType] = useState<'all' | 'reels' | 'feed'>('reels');
  const [open, setOpen] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const toast = useToast();
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['post-insights', acc, type, refresh],
    queryFn: () => api.get<any>(`/accounts/${acc}/post-insights${qs({ type, limit: 24, refresh: refresh ? '1' : undefined })}`),
    enabled: !!acc,
    retry: false,
  });
  const tracking = useQuery({ queryKey: ['post-tracking', acc], queryFn: () => api.get<any>(`/accounts/${acc}/post-tracking`), enabled: !!acc });
  const setTracking = useMutation({
    mutationFn: (enabled: boolean) => api.put(`/accounts/${acc}/post-tracking`, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['post-tracking', acc] }),
    onError: (e: Error) => toast.error(e.message),
  });
  const posts: any[] = list.data?.posts ?? [];
  return (
    <div>
      <PageHeader
        title="Post insights"
        subtitle={`Every metric Instagram gives per post${current ? ` for @${current.username}` : accounts[0] ? ` for @${accounts[0].username}` : ''}, rates worked out from them, and views over time.`}
        actions={<button className="btn-outline" onClick={() => setRefresh(Date.now())} disabled={list.isFetching || !acc}>Refresh</button>}
      />
      {!acc ? (
        <Empty title="No account connected" />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs tabs={[{ id: 'reels', label: 'Reels' }, { id: 'feed', label: 'Posts' }, { id: 'all', label: 'All' }]} value={type} onChange={(v) => setType(v as any)} />
            <div className="flex items-center gap-3 text-xs text-muted">
              {tracking.data && <span>{tracking.data.active} post(s) tracked over time · {tracking.data.snapshots} snapshots</span>}
              <Toggle checked={tracking.data?.post_tracking !== false} onChange={(v) => setTracking.mutate(v)} label="Track views over time" />
            </div>
          </div>
          {list.isLoading ? (
            <Loading />
          ) : list.error ? (
            <p className="text-sm text-bad">{(list.error as Error).message}</p>
          ) : !posts.length ? (
            <Empty title="No posts found" />
          ) : (
            <div className="card overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr>
                    <th className="th">Post</th>
                    <th className="th text-right">Views</th>
                    <th className="th text-right">Reach</th>
                    <th className="th text-right">Avg watch</th>
                    <th className="th text-right">Skip rate</th>
                    <th className="th text-right">Like rate</th>
                    <th className="th text-right">Share rate</th>
                    <th className="th text-right">Save rate</th>
                    <th className="th text-right">Follows</th>
                    <th className="th text-right">Views/hour</th>
                  </tr>
                </thead>
                <tbody>
                  {posts.map((p) => (
                    <tr key={p.id} className="hover:bg-paper cursor-pointer" onClick={() => setOpen(p.id)}>
                      <td className="td">
                        <div className="flex items-center gap-2 min-w-[200px]">
                          {p.thumbnail_url ? <img src={p.thumbnail_url} alt="" className="w-9 h-9 rounded object-cover bg-paper" /> : <div className="w-9 h-9 rounded bg-paper" />}
                          <div className="min-w-0">
                            <div className="truncate max-w-[220px]">{p.caption || '(no caption)'}</div>
                            <div className="text-[11px] text-muted">{p.kind === 'REELS' ? 'Reel' : 'Post'} · {p.timestamp ? new Date(p.timestamp).toLocaleDateString() : ''}{p.error ? ` · ${p.error}` : ''}</div>
                          </div>
                        </div>
                      </td>
                      <td className="td text-right tabular-nums">{fmt(p.metrics.views)}</td>
                      <td className="td text-right tabular-nums">{fmt(p.metrics.reach)}</td>
                      <td className="td text-right tabular-nums">{secs(p.derived.avg_watch_time_seconds)}</td>
                      <td className="td text-right tabular-nums">{pct(p.derived.skip_rate_percent)}</td>
                      <td className="td text-right tabular-nums">{pct(p.derived.like_rate_percent)}</td>
                      <td className="td text-right tabular-nums">{pct(p.derived.share_rate_percent)}</td>
                      <td className="td text-right tabular-nums">{pct(p.derived.save_rate_percent)}</td>
                      <td className="td text-right tabular-nums">{fmt(p.metrics.follows)}</td>
                      <td className="td text-right tabular-nums">{fmt(p.derived.avg_views_per_hour_since_posted, 1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-[11px] text-muted">
            Rates are worked out from Instagram's own numbers (for example like rate = likes ÷ views). “–” means Instagram did not give that number for the post.
            Instagram gives no audience per post and no view sources (Reels tab, Explore); see Analytics &gt; Audience for the account's audience.
          </p>
        </div>
      )}
      {open && acc && <PostDetail accountId={acc} mediaId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
