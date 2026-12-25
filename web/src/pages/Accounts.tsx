import { useEffect, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AtSign, RefreshCw, Plus, Trash2, Webhook, KeyRound } from 'lucide-react';
import { api, currentWorkspaceId, fmtDate } from '../lib/api';
import { useWorkspace } from '../lib/workspace';
import { useAccounts } from '../lib/account';
import { Avatar, Badge, Empty, Loading, PageHeader, Toggle, useToast, statusTone } from '../components/ui';

export function AccountsPage() {
  const { accounts, loading } = useAccounts();
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get('/settings') });

  useEffect(() => {
    const c = params.get('connected');
    const e = params.get('error');
    const skipped = params.get('skipped');
    if (c) toast.ok(`Connected ${c.split(',').map((u) => '@' + u.trim().replace(/^@/, '')).join(', ')}`);
    if (skipped) toast.error(`Not connected here because they belong to another workspace: ${skipped.split(',').map((u) => '@' + u).join(', ')}`);
    if (e) toast.error(e);
    if (c || e) {
      setParams({}, { replace: true });
      qc.invalidateQueries({ queryKey: ['accounts'] });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: string }) =>
      action === 'delete' ? api.del(`/accounts/${id}`) : api.post(`/accounts/${id}/${action}`),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: ['accounts'] });
      toast.ok(v.action === 'delete' ? 'Account removed' : 'Done');
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const toggle = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => api.patch(`/accounts/${id}`, { automation_enabled: on }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['accounts'] }),
    onError: (e: Error) => toast.error(e.message),
  });

  const configured = !!settings.data?.meta_app;
  const { isClient } = useWorkspace();
  const connectUrl = `/oauth/instagram/start?workspace=${encodeURIComponent(currentWorkspaceId())}`;

  return (
    <div>
      <PageHeader
        title="Instagram accounts"
        subtitle="Connect Instagram professional (business or creator) accounts. Each one is connected with Meta's official login."
        actions={
          configured ? (
            <a href={connectUrl} className="btn-accent">
              <Plus size={15} /> Connect account
            </a>
          ) : (
            isClient ? null : <Link to="/settings" className="btn-primary">Add Meta app first</Link>
          )
        }
      />
      {!configured && !settings.isLoading && (
        <div className="card p-4 mb-5 text-sm border-amber-200 bg-amber-50/50">
          {isClient ? 'The owner of this igauto has not set up the Meta app yet.' : <>Add your Meta app's Instagram app ID and secret in <Link className="underline" to="/settings">Settings</Link> before connecting accounts.</>}
        </div>
      )}
      {loading ? (
        <Loading />
      ) : accounts.length === 0 ? (
        <Empty icon={<AtSign size={18} />} title="No accounts connected">
          Click Connect account and log in with the Instagram account you want to automate. You can connect as many as you like.
        </Empty>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {accounts.map((a) => (
            <div key={a.id} className="card p-5">
              <div className="flex items-start gap-3">
                <Avatar src={a.profile_picture_url} name={a.username} size={48} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="font-semibold">@{a.username}</div>
                    <Badge tone={statusTone(a.status)}>{a.status.replace('_', ' ')}</Badge>
                  </div>
                  <div className="text-sm text-muted">{a.name}</div>
                  <div className="text-xs text-muted mt-1">
                    {a.followers_count?.toLocaleString() ?? '—'} followers · {a.media_count ?? '—'} posts
                  </div>
                </div>
              </div>
              {a.status_message && <p className="text-xs text-bad mt-3">{a.status_message}</p>}
              <BrandNotes account={a} />
              <dl className="grid grid-cols-2 gap-y-1.5 text-xs mt-4">
                <dt className="text-muted">Webhooks</dt>
                <dd>{a.webhook_subscribed ? <Badge tone="green">subscribed</Badge> : <Badge tone="amber">not subscribed</Badge>}</dd>
                <dt className="text-muted">Token renews by</dt>
                <dd>{a.token_expires_at ? fmtDate(a.token_expires_at) : a.api_host === 'facebook' ? 'does not expire' : '—'}</dd>
                <dt className="text-muted">Instagram ID</dt>
                <dd className="font-mono">{a.ig_id}</dd>
                <dt className="text-muted">Permissions</dt>
                <dd className="truncate" title={a.scopes.join(', ')}>{a.scopes.length ? a.scopes.map((s) => s.replace('instagram_business_', '').replace('instagram_', '')).join(', ') : '—'}</dd>
              </dl>
              <div className="flex items-center justify-between mt-4 pt-4 border-t border-line">
                <Toggle checked={a.automation_enabled} onChange={(on) => toggle.mutate({ id: a.id, on })} label="Automations on" />
                <div className="flex gap-1">
                  <button className="btn-ghost btn-sm" title="Sync profile" onClick={() => act.mutate({ id: a.id, action: 'sync' })}>
                    <RefreshCw size={14} />
                  </button>
                  <button className="btn-ghost btn-sm" title="Re-subscribe webhooks" onClick={() => act.mutate({ id: a.id, action: 'subscribe-webhooks' })}>
                    <Webhook size={14} />
                  </button>
                  <button className="btn-ghost btn-sm" title="Refresh access token" onClick={() => act.mutate({ id: a.id, action: 'refresh-token' })}>
                    <KeyRound size={14} />
                  </button>
                  {a.status !== 'active' && (
                    <a href={connectUrl} className="btn-outline btn-sm">Reconnect</a>
                  )}
                  <button
                    className="btn-ghost btn-sm text-bad"
                    title="Remove"
                    onClick={() => confirm(`Remove @${a.username}? Its contacts, messages and account-specific automations are deleted from igauto.`) && act.mutate({ id: a.id, action: 'delete' })}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function BrandNotes({ account }: { account: any }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState(account.brand_notes ?? '');
  const save = useMutation({
    mutationFn: () => api.patch(`/accounts/${account.id}`, { brand_notes: text }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['accounts'] }); toast.ok('Saved'); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <details className="mt-3">
      <summary className="text-xs font-medium cursor-pointer">About this account (used for AI Reel scripts){account.brand_notes ? '' : ' · not filled in'}</summary>
      <textarea className="input text-sm mt-2" rows={3} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)}
        placeholder="Audience, style (faceless, talking head…), what you sell, words to use or avoid" />
      <button className="btn-outline btn-sm mt-2" disabled={save.isPending || text === (account.brand_notes ?? '')} onClick={() => save.mutate()}>Save</button>
    </details>
  );
}
