import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs, TRIGGER_LABELS } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Empty, Loading, PageHeader } from '../components/ui';
import { PinterestSummaryCard } from './PinterestInsights';
import { InstagramInsightsSection } from './InstagramInsights';

export function MiniBars({ data, keys }: { data: any[]; keys: { key: string; color: string; label: string }[] }) {
  const values = data.flatMap((d) => keys.map((k) => Number(d[k.key] ?? 0)));
  if (!data.length || values.every((v) => v === 0)) return <div className="h-40 flex items-center justify-center text-sm text-muted">No activity yet</div>;
  const max = Math.max(1, ...values);
  return (
    <div>
      <div className="flex items-end gap-[3px] h-40" role="img" aria-label="Daily activity chart">
        {data.map((d) => (
          <div key={d.day} className="flex-1 flex items-end gap-[1px] h-full group relative">
            {keys.map((k) => (
              <div key={k.key} className="flex-1 rounded-t-sm" style={{ height: `${(Number(d[k.key] ?? 0) / max) * 100}%`, background: k.color, minHeight: Number(d[k.key]) ? 2 : 0 }} />
            ))}
            <div className="absolute bottom-full mb-1 left-1/2 -translate-x-1/2 hidden group-hover:block bg-ink text-white text-[11px] rounded px-2 py-1 whitespace-nowrap z-10">
              {d.day}: {keys.map((k) => `${k.label} ${d[k.key] ?? 0}`).join(' · ')}
            </div>
          </div>
        ))}
      </div>
      <div className="flex justify-between text-[11px] text-muted mt-1">
        <span>{data[0]?.day}</span>
        <div className="flex gap-3">
          {keys.map((k) => (
            <span key={k.key} className="flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm" style={{ background: k.color }} /> {k.label}
            </span>
          ))}
        </div>
        <span>{data.at(-1)?.day}</span>
      </div>
    </div>
  );
}


export function AnalyticsPage() {
  const { accountId, current, accounts } = useAccounts();
  const [days, setDays] = useState(30);
  const overview = useQuery({ queryKey: ['overview', accountId, days], queryFn: () => api.get(`/analytics/overview${qs({ account_id: accountId, days })}`) });
  const igId = accountId || accounts[0]?.id;

  return (
    <div>
      <PageHeader
        title="Analytics"
        subtitle="Automation results from igauto, account insights from Instagram, and Pinterest results."
        actions={
          <select className="input w-36" value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        }
      />
      <PinterestSummaryCard days={days} />
      {overview.isLoading ? (
        <Loading />
      ) : (
        <div className="space-y-4">
          <div className="card p-5">
            <div className="font-semibold mb-4">Messages and automations</div>
            <MiniBars data={overview.data?.daily ?? []} keys={[{ key: 'received', color: '#16161a', label: 'In' }, { key: 'sent', color: '#ff5a36', label: 'Out' }, { key: 'triggered', color: '#f6ad55', label: 'Triggered' }]} />
          </div>
          <div className="grid gap-4">
            <div className="card">
              <div className="px-5 pt-4 pb-2 font-semibold">Automations</div>
              <table className="w-full">
                <thead><tr><th className="th">Name</th><th className="th">Trigger</th><th className="th text-right">Fired</th></tr></thead>
                <tbody>
                  {(overview.data?.top_automations ?? []).map((a: any) => (
                    <tr key={a.id}><td className="td">{a.name}</td><td className="td text-muted">{TRIGGER_LABELS[a.trigger_type]}</td><td className="td text-right tabular-nums">{a.triggered}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {igId && <InstagramInsightsSection accountId={igId} username={current?.username ?? accounts[0]?.username} days={days} />}
        </div>
      )}
    </div>
  );
}
