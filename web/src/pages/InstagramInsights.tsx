import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { Empty, Loading, Tabs } from '../components/ui';
import { MiniBars } from './Analytics';

export const ACCOUNT_LABELS: Record<string, string> = {
  reach: 'Accounts reached',
  views: 'Views',
  accounts_engaged: 'Accounts engaged',
  total_interactions: 'Interactions',
  likes: 'Likes',
  comments: 'Comments',
  saves: 'Saves',
  shares: 'Shares',
  replies: 'Replies',
  reposts: 'Reposts',
  follows_and_unfollows: 'Follows and unfollows',
  profile_links_taps: 'Profile link taps',
  profile_views: 'Profile views',
  website_clicks: 'Website taps',
};

const DIM_LABELS: Record<string, string> = {
  REELS: 'Reels', REEL: 'Reels', FEED: 'Posts', STORY: 'Stories', AD: 'Ads', CAROUSEL_CONTAINER: 'Carousels', IGTV: 'Video', POST: 'Posts',
  FOLLOWER: 'Followers', NON_FOLLOWER: 'Non-followers', UNKNOWN: 'Unknown',
  F: 'Women', M: 'Men', U: 'Not specified',
  BOOK_NOW: 'Book now', CALL: 'Call', DIRECTION: 'Directions', EMAIL: 'Email', INSTANT_EXPERIENCE: 'Instant experience', TEXT: 'Text', UNDEFINED: 'Other',
  BIO_LINK_CLICKED: 'Bio link', OTHER: 'Other',
  SWIPE_FORWARD: 'Next story', TAP_BACK: 'Back', TAP_EXIT: 'Exit', TAP_FORWARD: 'Forward',
};
const BREAKDOWN_LABELS: Record<string, string> = {
  media_product_type: 'by content type',
  follow_type: 'followers vs non-followers',
  follower_type: 'followers vs non-followers',
  contact_button_type: 'by button',
  action_type: 'by action',
  story_navigation_action_type: 'by tap',
};

let regionNames: Intl.DisplayNames | null = null;
try {
  regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
} catch {}
export function dimLabel(k: string, breakdown?: string) {
  if (breakdown === 'country' && /^[A-Z]{2}$/.test(k)) return regionNames?.of(k) ?? k;
  return DIM_LABELS[k] ?? k;
}

const fmt = (n: number | null | undefined) => (n == null ? '–' : Number(n).toLocaleString());

/** Horizontal bars for one breakdown */
export function BarList({ data, breakdown, max = 10 }: { data: Record<string, number>; breakdown?: string; max?: number }) {
  const rows = Object.entries(data).sort((a, b) => b[1] - a[1]).slice(0, max);
  const total = Object.values(data).reduce((s, v) => s + v, 0);
  const top = Math.max(1, ...rows.map((r) => r[1]));
  if (!rows.length) return <p className="text-xs text-muted">No data</p>;
  return (
    <div className="space-y-1.5">
      {rows.map(([k, v]) => (
        <div key={k} className="text-xs">
          <div className="flex justify-between gap-2">
            <span className="truncate">{dimLabel(k, breakdown)}</span>
            <span className="tabular-nums text-muted">{fmt(v)}{total ? ` · ${Math.round((v / total) * 100)}%` : ''}</span>
          </div>
          <div className="h-1.5 rounded bg-paper mt-0.5">
            <div className="h-1.5 rounded bg-accent" style={{ width: `${(v / top) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function Series({ data, label }: { data: { date: string; value: number }[]; label: string }) {
  return <MiniBars data={data.map((d) => ({ day: d.date, v: d.value }))} keys={[{ key: 'v', color: '#ff5a36', label }]} />;
}

/** Account-level Instagram insights: totals, breakdowns, daily series */
export function AccountInsightsCard({ accountId, username, days }: { accountId: string; username?: string; days: number }) {
  const d = Math.min(days, 30);
  const [refresh, setRefresh] = useState(0);
  const ins = useQuery({
    queryKey: ['insights', accountId, d, refresh],
    queryFn: () => api.get<any>(`/accounts/${accountId}/insights${qs({ days: d, refresh: refresh ? '1' : undefined })}`),
    enabled: !!accountId,
    retry: false,
  });
  if (!accountId) return <div className="card p-5"><Empty title="No account connected" /></div>;
  const data = ins.data;
  return (
    <div className="card p-5">
      <div className="flex items-start justify-between gap-3 mb-1">
        <div>
          <div className="font-semibold">Instagram account insights {username ? `· @${username}` : ''}</div>
          <div className="text-xs text-muted">Last {d} days, from Instagram{days > 30 ? ' (Instagram allows up to 30 days)' : ''}. Organic only; Instagram can take up to 48 hours to finish counting.</div>
        </div>
        <button className="btn-outline btn-sm" onClick={() => setRefresh(Date.now())} disabled={ins.isFetching}>Refresh</button>
      </div>
      {ins.isLoading ? (
        <Loading />
      ) : ins.error ? (
        <p className="text-sm text-bad">{(ins.error as Error).message}</p>
      ) : (
        <div className="space-y-5 mt-4">
          {data.account && (
            <div className="grid grid-cols-3 gap-3">
              {[['Followers', data.account.followers_count], ['Following', data.account.follows_count], ['Posts', data.account.media_count]].map(([k, v]) => (
                <div key={String(k)} className="border border-line rounded-lg p-3 bg-paper/50">
                  <div className="text-xs text-muted">{k}</div>
                  <div className="text-lg font-semibold tabular-nums">{fmt(v as number)}</div>
                </div>
              ))}
            </div>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {Object.entries(data.totals as Record<string, number | null>).filter(([, v]) => v !== null).map(([k, v]) => (
              <div key={k} className="border border-line rounded-lg p-3">
                <div className="text-xs text-muted">{ACCOUNT_LABELS[k] ?? k}</div>
                <div className="text-lg font-semibold tabular-nums">{fmt(v)}</div>
              </div>
            ))}
          </div>
          {Object.keys(data.breakdowns ?? {}).length > 0 && (
            <div>
              <div className="text-sm font-semibold mb-2">Breakdowns</div>
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {Object.entries(data.breakdowns as Record<string, Record<string, Record<string, number>>>).flatMap(([metric, bys]) =>
                  Object.entries(bys).map(([by, vals]) => (
                    <div key={metric + by} className="border border-line rounded-lg p-3">
                      <div className="text-xs font-medium mb-2">{ACCOUNT_LABELS[metric] ?? metric} <span className="text-muted font-normal">{BREAKDOWN_LABELS[by] ?? by}</span></div>
                      <BarList data={vals} breakdown={by} />
                    </div>
                  )),
                )}
              </div>
            </div>
          )}
          <div className="grid md:grid-cols-2 gap-4">
            {data.series?.reach?.length > 0 && (
              <div>
                <div className="text-sm font-semibold mb-2">Accounts reached per day</div>
                <Series data={data.series.reach} label="Reach" />
              </div>
            )}
            {data.series?.follower_count?.length > 0 && (
              <div>
                <div className="text-sm font-semibold mb-2">New followers per day</div>
                <Series data={data.series.follower_count} label="Followers" />
              </div>
            )}
          </div>
          {Object.keys(data.errors ?? {}).length > 0 && (
            <details className="text-[11px] text-muted">
              <summary className="cursor-pointer">Not available for this account ({Object.keys(data.errors).length})</summary>
              <ul className="mt-1 space-y-0.5">
                {Object.entries(data.errors as Record<string, string>).map(([k, v]) => <li key={k}><b>{k}</b>: {v}</li>)}
              </ul>
            </details>
          )}
          <p className="text-[11px] text-muted">Instagram does not tell where views came from (Reels tab, Explore). The split by content type and followers vs non-followers above is the closest it gives.</p>
        </div>
      )}
    </div>
  );
}

const DEMO = [
  { id: 'country', label: 'Countries' },
  { id: 'city', label: 'Cities' },
  { id: 'age', label: 'Age' },
  { id: 'gender', label: 'Gender' },
];

/** Followers / engaged audience by age, gender, country, city, and when followers are online */
export function AudienceCard({ accountId }: { accountId: string }) {
  const [timeframe, setTimeframe] = useState<'this_month' | 'this_week'>('this_month');
  const [who, setWho] = useState<'followers' | 'engaged_audience'>('followers');
  const q = useQuery({ queryKey: ['audience', accountId, timeframe], queryFn: () => api.get<any>(`/accounts/${accountId}/audience${qs({ timeframe })}`), enabled: !!accountId, retry: false });
  if (!accountId) return null;
  const d = q.data;
  const groups = d?.[who] ?? {};
  const online = d?.online_followers;
  const maxOnline = Math.max(1, ...((online?.average_by_hour ?? []).map((x: any) => x.followers)));
  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div>
          <div className="font-semibold">Audience</div>
          <div className="text-xs text-muted">For the whole account (Instagram gives no audience per post). Needs 100+ followers or engaged accounts.</div>
        </div>
        <div className="flex gap-2">
          <select className="input w-36" value={who} onChange={(e) => setWho(e.target.value as any)} aria-label="Audience">
            <option value="followers">Followers</option>
            <option value="engaged_audience">Engaged accounts</option>
          </select>
          <select className="input w-32" value={timeframe} onChange={(e) => setTimeframe(e.target.value as any)} aria-label="Timeframe">
            <option value="this_month">This month</option>
            <option value="this_week">This week</option>
          </select>
        </div>
      </div>
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <p className="text-sm text-bad">{(q.error as Error).message}</p>
      ) : (
        <div className="space-y-5">
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {DEMO.map((g) => (
              <div key={g.id} className="border border-line rounded-lg p-3">
                <div className="text-xs font-medium mb-2">{g.label}</div>
                {groups[g.id] ? <BarList data={groups[g.id]} breakdown={g.id} max={8} /> : <p className="text-xs text-muted">No data from Instagram yet</p>}
              </div>
            ))}
          </div>
          <div>
            <div className="text-sm font-semibold">When followers are online</div>
            <div className="text-xs text-muted mb-2">
              Average followers online per hour over the last {online?.days?.length ?? 0} days. {online?.hour_note}
              {online?.busiest_hours?.length ? ` Busiest: ${online.busiest_hours.map((h: number) => `${h}:00`).join(', ')}.` : ''}
            </div>
            {online?.average_by_hour?.length ? (
              <div className="flex items-end gap-[3px] h-28" role="img" aria-label="Followers online by hour">
                {online.average_by_hour.map((x: any) => (
                  <div key={x.hour} className="flex-1 flex flex-col items-center justify-end h-full group relative">
                    <div className="w-full rounded-t-sm bg-ink" style={{ height: `${(x.followers / maxOnline) * 100}%`, minHeight: x.followers ? 2 : 0 }} />
                    <div className="text-[9px] text-muted mt-0.5">{x.hour % 3 === 0 ? x.hour : ''}</div>
                    <div className="absolute bottom-full mb-1 hidden group-hover:block bg-ink text-white text-[11px] rounded px-2 py-1 whitespace-nowrap z-10">{x.hour}:00 · {fmt(x.followers)}</div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted">No data from Instagram yet</p>
            )}
          </div>
          {Object.keys(d?.errors ?? {}).length > 0 && (
            <details className="text-[11px] text-muted">
              <summary className="cursor-pointer">Not available ({Object.keys(d.errors).length})</summary>
              <ul className="mt-1 space-y-0.5">
                {Object.entries(d.errors as Record<string, string>).map(([k, v]) => <li key={k}><b>{k}</b>: {v}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

export function InstagramInsightsSection({ accountId, username, days }: { accountId: string; username?: string; days: number }) {
  const [tab, setTab] = useState('account');
  return (
    <div className="space-y-4">
      <Tabs tabs={[{ id: 'account', label: 'Account' }, { id: 'audience', label: 'Audience' }]} value={tab} onChange={setTab} />
      {tab === 'account' ? <AccountInsightsCard accountId={accountId} username={username} days={days} /> : <AudienceCard accountId={accountId} />}
    </div>
  );
}
