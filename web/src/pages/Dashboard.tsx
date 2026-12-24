import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AtSign, MessageCircle, Zap, Users2, MousePointerClick, MessagesSquare, CheckCircle2, Circle, ArrowRight } from 'lucide-react';
import { api, qs, timeAgo, TRIGGER_LABELS } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Avatar, Badge, Loading, PageHeader } from '../components/ui';
import { MiniBars } from './Analytics';

function Stat({ label, value, icon: Icon }: { label: string; value: number | string; icon: any }) {
  return (
    <div className="card p-4">
      <div className="flex items-center justify-between text-muted text-xs">
        {label}
        <Icon size={15} />
      </div>
      <div className="text-2xl font-semibold mt-2 tabular-nums">{value}</div>
    </div>
  );
}

export function DashboardPage() {
  const { accountId, accounts } = useAccounts();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get('/settings') });
  const overview = useQuery({ queryKey: ['overview', accountId], queryFn: () => api.get(`/analytics/overview${qs({ account_id: accountId, days: 30 })}`) });
  const autos = useQuery({ queryKey: ['automations', accountId], queryFn: () => api.get<any[]>(`/automations${qs({ account_id: accountId })}`) });
  const convos = useQuery({ queryKey: ['conversations', accountId, 'dash'], queryFn: () => api.get<any[]>(`/conversations${qs({ account_id: accountId, limit: 6 })}`) });

  const steps = [
    { done: !!settings.data?.meta_app, label: 'Add your Meta app ID and secret', to: '/settings' },
    { done: accounts.length > 0, label: 'Connect an Instagram account', to: '/accounts' },
    { done: (autos.data ?? []).length > 0, label: 'Create your first automation', to: '/automations' },
    { done: false, label: 'Create an API key and connect your AI agent over MCP', to: '/settings?tab=api' },
  ];
  const setupDone = steps.slice(0, 3).every((s) => s.done);
  const t = overview.data?.totals;

  return (
    <div>
      <PageHeader title="Dashboard" subtitle="Last 30 days across your Instagram automations." />
      {!setupDone && (
        <div className="card p-5 mb-6 border-accent/30 bg-gradient-to-br from-white to-accent-soft">
          <div className="font-semibold mb-3">Get set up</div>
          <ol className="space-y-2">
            {steps.map((s) => (
              <li key={s.label}>
                <Link to={s.to} className="flex items-center gap-2 text-sm hover:underline">
                  {s.done ? <CheckCircle2 size={17} className="text-ok" /> : <Circle size={17} className="text-muted" />}
                  <span className={s.done ? 'text-muted line-through' : ''}>{s.label}</span>
                  {!s.done && <ArrowRight size={14} className="text-muted" />}
                </Link>
              </li>
            ))}
          </ol>
        </div>
      )}
      {overview.isLoading ? (
        <Loading />
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 mb-6">
            <Stat label="Messages in" value={t?.messages_received ?? 0} icon={MessageCircle} />
            <Stat label="Messages out" value={t?.messages_sent ?? 0} icon={MessageCircle} />
            <Stat label="Comments" value={t?.comments_received ?? 0} icon={MessagesSquare} />
            <Stat label="Automations fired" value={t?.automations_triggered ?? 0} icon={Zap} />
            <Stat label="Button clicks" value={t?.button_clicks ?? 0} icon={MousePointerClick} />
            <Stat label="New contacts" value={t?.new_contacts ?? 0} icon={Users2} />
          </div>
          <div className="grid lg:grid-cols-3 gap-4">
            <div className="card p-5 lg:col-span-2">
              <div className="flex items-center justify-between mb-4">
                <div className="font-semibold">Activity</div>
                <div className="text-xs text-muted">
                  {overview.data?.contacts?.in_window ?? 0} of {overview.data?.contacts?.total ?? 0} contacts can be messaged now
                </div>
              </div>
              <MiniBars data={overview.data?.daily ?? []} keys={[{ key: 'received', color: '#16161a', label: 'In' }, { key: 'sent', color: '#ff5a36', label: 'Out' }]} />
            </div>
            <div className="card p-5">
              <div className="font-semibold mb-3">Top automations</div>
              {(overview.data?.top_automations ?? []).length === 0 ? (
                <p className="text-sm text-muted">No automations yet.</p>
              ) : (
                <ul className="space-y-2.5">
                  {overview.data.top_automations.slice(0, 6).map((a: any) => (
                    <li key={a.id} className="flex items-center justify-between text-sm gap-2">
                      <div className="min-w-0">
                        <div className="truncate">{a.name}</div>
                        <div className="text-[11px] text-muted">{TRIGGER_LABELS[a.trigger_type]}</div>
                      </div>
                      <span className="tabular-nums font-medium">{a.triggered}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="grid lg:grid-cols-2 gap-4 mt-4">
            <div className="card p-5">
              <div className="flex items-center justify-between mb-3">
                <div className="font-semibold">Latest conversations</div>
                <Link to="/inbox" className="text-xs text-accent-2 hover:underline">Open inbox</Link>
              </div>
              {(convos.data ?? []).length === 0 ? (
                <p className="text-sm text-muted">Messages appear here once people DM, comment or reply to your stories.</p>
              ) : (
                <ul className="divide-y divide-line">
                  {convos.data!.map((c) => (
                    <li key={c.id}>
                      <Link to={`/inbox/${c.id}`} className="flex items-center gap-3 py-2.5">
                        <Avatar src={c.profile_pic} name={c.username ?? c.name} size={32} />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium truncate">{c.username ? `@${c.username}` : c.name ?? c.igsid}</div>
                          <div className="text-xs text-muted truncate">{c.last_message_preview}</div>
                        </div>
                        <div className="text-[11px] text-muted">{timeAgo(c.last_interaction_at)}</div>
                        {c.unread_count > 0 && <Badge tone="accent">{c.unread_count}</Badge>}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="card p-5">
              <div className="flex items-center justify-between mb-3">
                <div className="font-semibold">Accounts</div>
                <Link to="/accounts" className="text-xs text-accent-2 hover:underline">Manage</Link>
              </div>
              {accounts.length === 0 ? (
                <p className="text-sm text-muted flex items-center gap-2"><AtSign size={15} /> No Instagram accounts connected yet.</p>
              ) : (
                <ul className="space-y-3">
                  {accounts.map((a) => (
                    <li key={a.id} className="flex items-center gap-3">
                      <Avatar src={a.profile_picture_url} name={a.username} />
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium">@{a.username}</div>
                        <div className="text-xs text-muted">{a.followers_count?.toLocaleString() ?? '—'} followers</div>
                      </div>
                      <Badge tone={a.status === 'active' ? 'green' : 'red'}>{a.status.replace('_', ' ')}</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
