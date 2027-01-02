import { FormEvent, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Send } from 'lucide-react';
import { api, fmtDate, timeAgo } from '../lib/api';
import { PinterestAppCard } from './Pinterest';
import { TikTokAppCard } from './TikTok';
import { YouTubeAppCard } from './YouTube';
import { Badge, CopyField, Field, Loading, Modal, PageHeader, Tabs, Toggle, statusTone, useToast } from '../components/ui';
import { useWorkspace } from '../lib/workspace';
import { AiProvidersTab } from './settings/AiProviders';
import { WorkspacesTab } from './settings/Workspaces';

const ALL_TABS = [
  { id: 'meta', label: 'Meta app', agency: true },
  { id: 'pinterest', label: 'Pinterest app', agency: true },
  { id: 'tiktok', label: 'TikTok app', agency: true },
  { id: 'youtube', label: 'YouTube app', agency: true },
  { id: 'ai', label: 'AI providers' },
  { id: 'api', label: 'API & MCP' },
  { id: 'competitors', label: 'Competitors & Apify', agency: true },
  { id: 'webhooks', label: 'Outgoing webhooks' },
  { id: 'data', label: 'Tags & fields' },
  { id: 'team', label: 'Team & password' },
  { id: 'workspaces', label: 'Workspaces', owner: true },
  { id: 'logs', label: 'Logs', agency: true },
];

export function SettingsPage() {
  const [params, setParams] = useSearchParams();
  const { me, isOwner, isClient } = useWorkspace();
  const toast = useToast();
  useEffect(() => {
    const e = params.get('error');
    if (e) toast.error(e);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!me) return <Loading />;
  const TABS = ALL_TABS.filter((t) => (!t.agency || !isClient) && (!t.owner || isOwner));
  const wanted = params.get('tab') ?? (isClient ? 'ai' : 'meta');
  const tab = TABS.some((t) => t.id === wanted) ? wanted : TABS[0]!.id;
  return (
    <div>
      <PageHeader title="Settings" subtitle={me && (me.agency ? me.workspaces.length > 1 : true) ? `Workspace: ${me.workspace.name}. AI providers, API keys, webhooks, tags and payments belong to this workspace.` : undefined} />
      {params.get('welcome') && (
        <div className="card p-4 mb-5 bg-accent-soft border-accent/30 text-sm">
          Welcome! Start by adding your Meta app below, then connect your Instagram accounts.
        </div>
      )}
      <Tabs tabs={TABS} value={tab} onChange={(id) => setParams({ tab: id })} />
      {tab === 'meta' && <MetaTab />}
      {tab === 'ai' && <AiProvidersTab />}
      {tab === 'youtube' && <div className="max-w-xl"><YouTubeAppCard canEdit={isOwner} /><p className="text-xs text-muted mt-3">Connect channels, upload videos and set up comment auto-replies on the <a className="text-accent-2 hover:underline" href="/youtube?tab=channels">YouTube page</a>.</p></div>}
      {tab === 'tiktok' && <div className="max-w-xl"><TikTokAppCard canEdit={isOwner} /><p className="text-xs text-muted mt-3">Connect accounts, schedule posts and set up comment auto-replies on the <a className="text-accent-2 hover:underline" href="/tiktok?tab=accounts">TikTok page</a>.</p></div>}
      {tab === 'pinterest' && <div className="max-w-xl"><PinterestAppCard canEdit={isOwner} /><p className="text-xs text-muted mt-3">Connect accounts, research trends and schedule Pins on the <a className="text-accent-2 hover:underline" href="/pinterest?tab=accounts">Pinterest page</a>.</p></div>}
      {tab === 'workspaces' && <WorkspacesTab />}
      {tab === 'api' && <ApiTab />}
      {tab === 'competitors' && <ApifyTab />}
      {tab === 'webhooks' && <WebhooksTab />}
      {tab === 'data' && <DataTab />}
      {tab === 'team' && <TeamTab />}
      {tab === 'logs' && <LogsTab />}
    </div>
  );
}

function MetaTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['settings'], queryFn: () => api.get('/settings') });
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  const [mode, setMode] = useState<'unified' | 'instagram'>('unified');
  const [configId, setConfigId] = useState('');
  useEffect(() => {
    if (data?.meta_app) {
      setAppId(data.meta_app.app_id);
      setConfigId(data.meta_app.login_config_id ?? '');
      setMode(data.meta_app.login_config_id ? 'unified' : 'instagram');
    }
  }, [data]);
  const unified = mode === 'unified';
  const save = useMutation({
    mutationFn: () =>
      api.put('/settings/meta-app', {
        app_id: appId.trim(),
        app_secret: secret.trim() || undefined,
        login_config_id: unified ? configId.trim() : '',
      }),
    onSuccess: () => {
      setSecret('');
      qc.invalidateQueries({ queryKey: ['settings'] });
      toast.ok('Meta app saved');
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const rotate = useMutation({
    mutationFn: () => api.post('/settings/verify-token/rotate'),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings'] });
      toast.ok('New verify token created. Update it in your Meta app webhook settings.');
    },
  });
  if (isLoading) return <Loading />;
  const u = data.urls;
  return (
    <div className="grid lg:grid-cols-5 gap-5">
      <form
        className="card p-5 lg:col-span-2 self-start"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="font-semibold mb-1">Meta app credentials</div>
        <p className="text-xs text-muted mb-3">
          In your Meta app open Use cases, then "Manage messaging &amp; content on Instagram". The page names the login type your app uses.
        </p>
        <Field label="Login type">
          <div className="flex flex-col gap-1.5 text-sm">
            <label className="flex items-start gap-2">
              <input type="radio" name="mode" className="mt-1" checked={unified} onChange={() => setMode('unified')} />
              <span><b>Unified login</b> (newer apps: the page says "API setup with Unified login")</span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="mode" className="mt-1" checked={!unified} onChange={() => setMode('instagram')} />
              <span><b>Instagram login</b> (older apps: the page says "API setup with Instagram business login")</span>
            </label>
          </div>
        </Field>
        {unified ? (
          <>
            <Field label="App ID (App settings > Basic)" hint="The App ID shown at the top of your Meta app dashboard.">
              <input className="input font-mono" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="1234567890123456" required />
            </Field>
            <Field label="App secret (App settings > Basic)" hint={data.meta_app ? 'Saved and encrypted. Leave empty to keep it.' : 'Stored encrypted. It is never shown again.'}>
              <input className="input font-mono" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={data.meta_app ? '••••••••••••' : ''} required={!data.meta_app} />
            </Field>
            <Field label="Login configuration ID" hint={'From "API setup with Unified login" > Configure your app. Pick a configuration marked "Instagram Login Compatible".'}>
              <input className="input font-mono" value={configId} onChange={(e) => setConfigId(e.target.value)} placeholder="1234567890123456" required />
            </Field>
          </>
        ) : (
          <>
            <Field label="Instagram app ID (from Instagram > API setup)" hint="Not the App ID at the top of the Meta dashboard or in App settings > Basic. Using that one gives Instagram's error &quot;Invalid platform app&quot;.">
              <input className="input font-mono" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="1234567890123456" required />
            </Field>
            <Field label="Instagram app secret (from the same page)" hint={data.meta_app ? 'Saved and encrypted. Leave empty to keep it.' : 'Stored encrypted. It is never shown again.'}>
              <input className="input font-mono" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={data.meta_app ? '••••••••••••' : ''} required={!data.meta_app} />
            </Field>
          </>
        )}
        <button className="btn-primary" disabled={save.isPending}>Save</button>
        {data.meta_app && <Badge tone="green">configured</Badge>}
      </form>
      <div className="card p-5 lg:col-span-3 space-y-4">
        <div className="font-semibold">Paste these into your Meta app</div>
        <Field label={unified ? 'OAuth redirect URI (Unified login > Redirect URL)' : 'OAuth redirect URI (Instagram > Business login settings)'}><CopyField value={u.oauthRedirectUrl} /></Field>
        <Field label={unified ? 'Webhook callback URL (Unified login > Configure webhooks)' : 'Webhook callback URL (Instagram > Configure webhooks)'}><CopyField value={u.webhookUrl} /></Field>
        <Field label="Webhook verify token" hint={<button type="button" className="underline" onClick={() => rotate.mutate()}>Create a new token</button>}>
          {data.meta_app ? <CopyField value={data.meta_app.verify_token} secret /> : <p className="text-sm text-muted">Save your app first.</p>}
        </Field>
        <Field label="Webhook fields to subscribe">
          <div className="flex flex-wrap gap-1.5">
            {data.webhook_fields.map((f: string) => <Badge key={f}>{f}</Badge>)}
          </div>
        </Field>
        <Field label="Deauthorize callback URL"><CopyField value={u.deauthorizeUrl} /></Field>
        <Field label="Data deletion request URL"><CopyField value={u.dataDeletionUrl} /></Field>
        <Field label="Privacy policy URL"><CopyField value={u.privacyUrl} /></Field>
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">Step-by-step Meta app setup</summary>
          <ol className="list-decimal pl-5 mt-2 space-y-1.5 text-muted">
            <li>Go to developers.facebook.com, My Apps, and open your app (or Create app with the use case "Manage messaging &amp; content on Instagram").</li>
            <li>Open Use cases, then that Instagram use case. If you see "API setup with Unified login", choose Unified login on the left. If you see "API setup with Instagram business login", choose Instagram login.</li>
            <li>Unified login: under "Configure your app" pick or create a configuration marked "Instagram Login Compatible" and copy its Configuration ID. Register the OAuth redirect URI above under Redirect URL. Copy the App ID and App secret from App settings &gt; Basic.</li>
            <li>Instagram login: copy the Instagram app ID and Instagram app secret from "API setup with Instagram business login", and add the OAuth redirect URI under "Set up Instagram business login".</li>
            <li>Under "Configure webhooks", paste the callback URL and verify token, click Verify and save, then subscribe to the fields shown above.</li>
            <li>In App settings, add the privacy policy, deauthorize and data deletion URLs.</li>
            <li>While the app is in Development mode, add each Instagram account as an Instagram tester (App roles) and accept the invite in Instagram. Then click Connect account on the Accounts page.</li>
            <li>To automate accounts you don't own or manage, or to let any Instagram user trigger automations in Live mode, submit App Review for the instagram_business_* permissions and Advanced Access.</li>
          </ol>
        </details>
      </div>
    </div>
  );
}

function ApiTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get('/settings') });
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: () => api.get<any[]>('/api-keys') });
  const [name, setName] = useState('');
  const [newKey, setNewKey] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.post('/api-keys', { name: name || 'AI agent' }),
    onSuccess: (r) => {
      setNewKey(r.key);
      setName('');
      qc.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.del(`/api-keys/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['api-keys'] }),
  });
  const mcpUrl = settings.data?.urls?.mcpUrl ?? '';
  const claudeConfig = JSON.stringify({ mcpServers: { igauto: { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer YOUR_API_KEY' } } } }, null, 2);
  return (
    <div className="grid lg:grid-cols-2 gap-5">
      <div className="card p-5 self-start">
        <div className="font-semibold mb-1">API keys</div>
        <p className="text-xs text-muted mb-4">Keys give full access to the REST API and the MCP server, for this workspace only. Keep them secret.</p>
        <form className="flex gap-2 mb-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <input className="input" placeholder="Key name, e.g. Claude agent" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn-primary"><Plus size={14} /> Create</button>
        </form>
        <table className="w-full">
          <tbody>
            {(keys.data ?? []).map((k) => (
              <tr key={k.id}>
                <td className="td">
                  <div className="font-medium">{k.name}</div>
                  <div className="text-xs text-muted font-mono">{k.prefix}…</div>
                </td>
                <td className="td text-xs text-muted">{k.last_used_at ? `used ${timeAgo(k.last_used_at)}` : 'never used'}</td>
                <td className="td text-right">
                  {k.revoked_at ? <Badge tone="red">revoked</Badge> : (
                    <button className="btn-danger btn-sm" onClick={() => confirm('Revoke this key? Agents using it stop working.') && revoke.mutate(k.id)}>Revoke</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card p-5 space-y-4">
        <div className="font-semibold">Connect an AI agent (MCP)</div>
        <Field label="MCP server URL (Streamable HTTP)"><CopyField value={mcpUrl} /></Field>
        <Field label="Header"><CopyField value="Authorization: Bearer YOUR_API_KEY" /></Field>
        <Field label="Claude Code">
          <CopyField value={`claude mcp add --transport http igauto ${mcpUrl} --header "Authorization: Bearer YOUR_API_KEY"`} />
        </Field>
        <Field label="JSON config (Claude Desktop, Cursor and others)">
          <pre className="input font-mono text-xs whitespace-pre overflow-x-auto">{claudeConfig}</pre>
        </Field>
        <Field label="REST API base"><CopyField value={settings.data?.urls?.apiBase ?? ''} /></Field>
        <p className="text-xs text-muted">The agent can list accounts, read the inbox, reply, build flows and automations, run broadcasts, schedule posts and read analytics. It starts with the get_flow_guide tool.</p>
      </div>
      <Modal open={!!newKey} onClose={() => setNewKey(null)} title="Your new API key" footer={<button className="btn-primary" onClick={() => setNewKey(null)}>I saved it</button>}>
        <p className="text-sm text-muted mb-3">Copy it now. It is shown only once.</p>
        <CopyField value={newKey ?? ''} />
        <p className="text-sm text-muted mt-4 mb-2">Ready-to-paste command for Claude Code:</p>
        <CopyField value={`claude mcp add --transport http igauto ${mcpUrl} --header "Authorization: Bearer ${newKey ?? ''}"`} />
      </Modal>
    </div>
  );
}

function WebhooksTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const hooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api.get<any[]>('/webhooks') });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get('/settings') });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: '', url: '', events: ['*'] as string[] });
  const create = useMutation({
    mutationFn: () => api.post('/webhooks', form),
    onSuccess: () => {
      setOpen(false);
      setForm({ name: '', url: '', events: ['*'] });
      qc.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const upd = useMutation({ mutationFn: ({ id, ...b }: any) => api.patch(`/webhooks/${id}`, b), onSuccess: () => qc.invalidateQueries({ queryKey: ['webhooks'] }) });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/webhooks/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['webhooks'] }) });
  const test = useMutation({ mutationFn: (id: string) => api.post(`/webhooks/${id}/test`), onSuccess: () => { toast.ok('Test event queued'); setTimeout(() => qc.invalidateQueries({ queryKey: ['webhooks'] }), 2500); } });
  const types: string[] = settings.data?.outgoing_event_types ?? [];
  return (
    <div>
      <div className="flex justify-between items-center mb-4">
        <p className="text-sm text-muted max-w-xl">Send events (new message, comment, tag added, flow notify…) to n8n, Make, Zapier or your own server. Each request is signed with an X-Igauto-Signature HMAC-SHA256 header.</p>
        <button className="btn-primary" onClick={() => setOpen(true)}><Plus size={14} /> Add webhook</button>
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Name</th><th className="th">URL</th><th className="th">Events</th><th className="th">Last delivery</th><th className="th">Signing secret</th><th className="th" /></tr></thead>
          <tbody>
            {(hooks.data ?? []).map((h) => (
              <tr key={h.id}>
                <td className="td"><Toggle checked={h.active} onChange={(v) => upd.mutate({ id: h.id, active: v })} label={h.name} /></td>
                <td className="td font-mono text-xs max-w-[220px] truncate">{h.url}</td>
                <td className="td text-xs">{h.events.join(', ')}</td>
                <td className="td text-xs">{h.last_sent_at ? <>{h.last_status ? <Badge tone={h.last_status < 300 ? 'green' : 'red'}>{h.last_status}</Badge> : null} {h.last_error && <span className="text-bad">{h.last_error}</span>} {timeAgo(h.last_sent_at)}</> : '—'}</td>
                <td className="td w-56"><CopyField value={h.secret} secret /></td>
                <td className="td text-right whitespace-nowrap">
                  <button className="btn-ghost btn-sm" onClick={() => test.mutate(h.id)} title="Send test"><Send size={14} /></button>
                  <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Delete webhook?') && del.mutate(h.id)} title="Delete"><Trash2 size={14} /></button>
                </td>
              </tr>
            ))}
            {!hooks.data?.length && <tr><td className="td text-muted" colSpan={6}>No webhooks yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="Add webhook" footer={<button className="btn-primary" onClick={() => create.mutate()} disabled={!form.url}>Save</button>}>
        <Field label="Name"><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="URL"><input className="input" placeholder="https://n8n.example.com/webhook/…" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} /></Field>
        <Field label="Events">
          <div className="flex flex-wrap gap-2">
            {types.map((t) => (
              <label key={t} className="flex items-center gap-1 text-xs">
                <input type="checkbox" checked={form.events.includes(t)} onChange={(e) => setForm({ ...form, events: e.target.checked ? [...form.events.filter((x) => (t === '*' ? false : x !== '*')), t] : form.events.filter((x) => x !== t) })} />
                {t === '*' ? 'All events' : t}
              </label>
            ))}
          </div>
        </Field>
      </Modal>
    </div>
  );
}

function DataTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<any[]>('/tags') });
  const fields = useQuery({ queryKey: ['fields'], queryFn: () => api.get<any[]>('/fields') });
  const [tag, setTag] = useState('');
  const [field, setField] = useState({ key: '', name: '', type: 'text' });
  const addTag = useMutation({ mutationFn: () => api.post('/tags', { name: tag }), onSuccess: () => { setTag(''); qc.invalidateQueries({ queryKey: ['tags'] }); }, onError: (e: Error) => toast.error(e.message) });
  const delTag = useMutation({ mutationFn: (id: string) => api.del(`/tags/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['tags'] }) });
  const colorTag = useMutation({ mutationFn: ({ id, color }: any) => api.patch(`/tags/${id}`, { color }), onSuccess: () => qc.invalidateQueries({ queryKey: ['tags'] }) });
  const addField = useMutation({ mutationFn: () => api.post('/fields', field), onSuccess: () => { setField({ key: '', name: '', type: 'text' }); qc.invalidateQueries({ queryKey: ['fields'] }); }, onError: (e: Error) => toast.error(e.message) });
  const delField = useMutation({ mutationFn: (id: string) => api.del(`/fields/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['fields'] }) });
  return (
    <div className="grid md:grid-cols-2 gap-5">
      <div className="card p-5 self-start">
        <div className="font-semibold mb-3">Tags</div>
        <form className="flex gap-2 mb-3" onSubmit={(e) => { e.preventDefault(); if (tag.trim()) addTag.mutate(); }}>
          <input className="input" placeholder="New tag" value={tag} onChange={(e) => setTag(e.target.value)} />
          <button className="btn-primary">Add</button>
        </form>
        <ul className="divide-y divide-line">
          {(tags.data ?? []).map((t) => (
            <li key={t.id} className="flex items-center gap-2 py-2">
              <input type="color" value={t.color} onChange={(e) => colorTag.mutate({ id: t.id, color: e.target.value })} className="w-6 h-6 rounded border-0 p-0 bg-transparent" aria-label={`Color of ${t.name}`} />
              <span className="flex-1 text-sm">{t.name}</span>
              <span className="text-xs text-muted">{t.contacts} contacts</span>
              <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete tag ${t.name}?`) && delTag.mutate(t.id)} aria-label="Delete tag"><Trash2 size={13} /></button>
            </li>
          ))}
        </ul>
      </div>
      <div className="card p-5 self-start">
        <div className="font-semibold mb-3">Custom fields</div>
        <form className="grid grid-cols-[1fr_1fr_100px_auto] gap-2 mb-3" onSubmit={(e) => { e.preventDefault(); addField.mutate(); }}>
          <input className="input font-mono" placeholder="key" value={field.key} onChange={(e) => setField({ ...field, key: e.target.value })} />
          <input className="input" placeholder="Label" value={field.name} onChange={(e) => setField({ ...field, name: e.target.value })} />
          <select className="input" value={field.type} onChange={(e) => setField({ ...field, type: e.target.value })} aria-label="Field type">
            {['text', 'number', 'email', 'phone', 'date', 'boolean'].map((t) => <option key={t}>{t}</option>)}
          </select>
          <button className="btn-primary">Add</button>
        </form>
        <ul className="divide-y divide-line">
          {(fields.data ?? []).map((f) => (
            <li key={f.id} className="flex items-center gap-2 py-2 text-sm">
              <span className="font-mono text-xs bg-paper px-1.5 py-0.5 rounded">{`{{field.${f.key}}}`}</span>
              <span className="flex-1">{f.name}</span>
              <Badge>{f.type}</Badge>
              <button className="btn-ghost btn-sm text-bad" onClick={() => delField.mutate(f.id)} aria-label="Delete field"><Trash2 size={13} /></button>
            </li>
          ))}
          {!fields.data?.length && <li className="text-sm text-muted py-2">Fields are created when an input step saves an answer, or here.</li>}
        </ul>
      </div>
    </div>
  );
}

function TeamTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { isOwner } = useWorkspace();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<any[]>('/users') });
  const [pw, setPw] = useState({ current: '', next: '' });
  const [nu, setNu] = useState({ email: '', name: '', password: '' });
  const change = useMutation({ mutationFn: () => api.auth.changePassword(pw.current, pw.next), onSuccess: () => { setPw({ current: '', next: '' }); toast.ok('Password changed. Other sessions were logged out.'); }, onError: (e: Error) => toast.error(e.message) });
  const add = useMutation({ mutationFn: () => api.post('/users', nu), onSuccess: () => { setNu({ email: '', name: '', password: '' }); qc.invalidateQueries({ queryKey: ['users'] }); toast.ok('Team member added'); }, onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/users/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['users'] }), onError: (e: Error) => toast.error(e.message) });
  return (
    <div className="grid md:grid-cols-2 gap-5">
      <div className="card p-5 self-start">
        <div className="font-semibold mb-3">Team</div>
        <ul className="divide-y divide-line mb-4">
          {(users.data ?? []).map((u) => (
            <li key={u.id} className="flex items-center gap-2 py-2 text-sm">
              <div className="flex-1"><div>{u.name || u.email}</div><div className="text-xs text-muted">{u.email} · since {fmtDate(u.created_at)}</div></div>
              <Badge tone={u.role === 'owner' ? 'accent' : 'gray'}>{u.role}</Badge>
              {isOwner && u.role !== 'owner' && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Remove ${u.email}?`) && del.mutate(u.id)} aria-label="Remove user"><Trash2 size={13} /></button>}
            </li>
          ))}
        </ul>
        {isOwner && <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
          <div className="text-xs font-medium text-muted">Add a team member (can use the inbox and automations, can't change the Meta app or API keys)</div>
          <input className="input" placeholder="Email" type="email" value={nu.email} onChange={(e) => setNu({ ...nu, email: e.target.value })} required />
          <input className="input" placeholder="Name" value={nu.name} onChange={(e) => setNu({ ...nu, name: e.target.value })} />
          <input className="input" placeholder="Temporary password (10+ characters)" type="password" autoComplete="new-password" value={nu.password} onChange={(e) => setNu({ ...nu, password: e.target.value })} required />
          <button className="btn-primary">Add member</button>
          <div className="text-xs text-muted">Client logins are added under Settings › Workspaces.</div>
        </form>}
      </div>
      <form className="card p-5 self-start" onSubmit={(e) => { e.preventDefault(); change.mutate(); }}>
        <div className="font-semibold mb-3">Change your password</div>
        <Field label="Current password"><input className="input" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required /></Field>
        <Field label="New password (10+ characters)"><input className="input" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required minLength={10} /></Field>
        <button className="btn-primary">Change password</button>
      </form>
    </div>
  );
}

function LogsTab() {
  const [which, setWhich] = useState<'webhook' | 'jobs'>('webhook');
  const [detail, setDetail] = useState<any>(null);
  const wh = useQuery({ queryKey: ['logs-wh'], queryFn: () => api.get<any[]>('/logs/webhook-events?limit=100'), enabled: which === 'webhook', refetchInterval: 10_000 });
  const jobs = useQuery({ queryKey: ['logs-jobs'], queryFn: () => api.get<any[]>('/logs/jobs?limit=100'), enabled: which === 'jobs', refetchInterval: 10_000 });
  return (
    <div>
      <div className="flex gap-2 mb-3">
        <button className={which === 'webhook' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setWhich('webhook')}>Incoming Instagram webhooks</button>
        <button className={which === 'jobs' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setWhich('jobs')}>Background jobs</button>
      </div>
      <div className="card overflow-x-auto">
        {which === 'webhook' ? (
          <table className="w-full">
            <thead><tr><th className="th">Received</th><th className="th">Status</th><th className="th">Summary</th><th className="th">Error</th></tr></thead>
            <tbody>
              {(wh.data ?? []).map((e) => {
                const entry = e.payload?.entry?.[0];
                const summary = entry?.changes?.[0]?.field ?? (entry?.messaging?.[0] ? Object.keys(entry.messaging[0]).filter((k) => !['sender', 'recipient', 'timestamp'].includes(k)).join(',') : '');
                return (
                  <tr key={e.id} className="cursor-pointer hover:bg-paper" onClick={() => setDetail(e.payload)}>
                    <td className="td text-xs">{fmtDate(e.received_at)}</td>
                    <td className="td"><Badge tone={statusTone(e.status)}>{e.status}</Badge></td>
                    <td className="td text-xs font-mono">{summary}</td>
                    <td className="td text-xs text-bad">{e.error}</td>
                  </tr>
                );
              })}
              {!wh.data?.length && <tr><td className="td text-muted" colSpan={4}>Nothing received yet. Check the webhook setup in your Meta app.</td></tr>}
            </tbody>
          </table>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Job</th><th className="th">Status</th><th className="th">Attempts</th><th className="th">Run at</th><th className="th">Error</th></tr></thead>
            <tbody>
              {(jobs.data ?? []).map((j) => (
                <tr key={j.id}>
                  <td className="td text-xs font-mono">{j.type}</td>
                  <td className="td"><Badge tone={statusTone(j.status)}>{j.status}</Badge></td>
                  <td className="td text-xs">{j.attempts}</td>
                  <td className="td text-xs">{fmtDate(j.run_at)}</td>
                  <td className="td text-xs text-bad max-w-md truncate" title={j.last_error ?? ''}>{j.last_error}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <Modal open={!!detail} onClose={() => setDetail(null)} title="Webhook payload" wide>
        <pre className="text-xs font-mono bg-paper p-3 rounded-lg overflow-auto max-h-[60vh]">{JSON.stringify(detail, null, 2)}</pre>
      </Modal>
    </div>
  );
}

function ApifyTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['apify-settings'], queryFn: () => api.get('/settings/apify') });
  const [token, setToken] = useState('');
  const [f, setF] = useState<any>(null);
  useEffect(() => {
    if (data) setF({ actorId: data.actorId, tiktokActorId: data.tiktokActorId, maxChargePerRunUsd: data.maxChargePerRunUsd, monthlyBudgetUsd: data.monthlyBudgetUsd, useForDiscovery: data.useForDiscovery, useForScanFallback: data.useForScanFallback });
  }, [data]);
  const save = useMutation({
    mutationFn: () => api.put('/settings/apify', { ...f, maxChargePerRunUsd: Number(f.maxChargePerRunUsd), monthlyBudgetUsd: Number(f.monthlyBudgetUsd), ...(token.trim() ? { token: token.trim() } : {}) }),
    onSuccess: () => {
      setToken('');
      qc.invalidateQueries({ queryKey: ['apify-settings'] });
      toast.ok('Saved');
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const test = useMutation({
    mutationFn: () => api.post('/settings/apify/test', token.trim() ? { token: token.trim() } : {}),
    onSuccess: (r: any) => toast.ok(`Apify token works (account ${r.username ?? 'ok'}${r.plan ? `, ${r.plan} plan` : ''})`),
    onError: (e: Error) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: () => api.put('/settings/apify', { token: null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['apify-settings'] });
      toast.ok('Apify token removed');
    },
  });
  if (isLoading || !f) return <Loading />;
  return (
    <div className="grid lg:grid-cols-5 gap-5">
      <form className="card p-5 lg:col-span-3 self-start" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        <div className="font-semibold mb-1">Apify</div>
        <p className="text-xs text-muted mb-3">
          Apify is used only where Meta's official API can't help: to search Instagram for pages in a niche, and to read pages that are personal accounts.
          Apify charges your Apify account for these runs; the limits below cap what igauto spends.
        </p>
        <Field label="Apify API token" hint={data.has_token ? <>Saved and encrypted (ends {data.token_hint}). Leave empty to keep it. <button type="button" className="underline text-bad" onClick={() => confirm('Remove the Apify token?') && remove.mutate()}>Remove</button></> : 'In Apify: Settings > API & Integrations > Personal API tokens.'}>
          <input className="input font-mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={data.has_token ? '••••••••••••' : 'apify_api_…'} />
        </Field>
        <div className="grid sm:grid-cols-3 gap-x-4">
          <Field label="Instagram actor" hint="Default: apify~instagram-scraper"><input className="input font-mono text-xs" value={f.actorId} onChange={(e) => setF({ ...f, actorId: e.target.value })} /></Field>
          <Field label="TikTok actor" hint="Default: clockworks~tiktok-scraper"><input className="input font-mono text-xs" value={f.tiktokActorId ?? ''} onChange={(e) => setF({ ...f, tiktokActorId: e.target.value })} /></Field>
          <Field label="Max cost per run (USD)"><input className="input" type="number" step="0.05" min={0} value={f.maxChargePerRunUsd} onChange={(e) => setF({ ...f, maxChargePerRunUsd: e.target.value })} /></Field>
          <Field label="Monthly budget (USD)" hint={`Used this month: $${Number(data.spent_this_month_usd).toFixed(2)}`}><input className="input" type="number" step="1" min={0} value={f.monthlyBudgetUsd} onChange={(e) => setF({ ...f, monthlyBudgetUsd: e.target.value })} /></Field>
        </div>
        <div className="flex flex-col gap-2 mb-4">
          <Toggle checked={f.useForDiscovery} onChange={(v) => setF({ ...f, useForDiscovery: v })} label="Use Apify to find competitors in a niche" />
          <Toggle checked={f.useForScanFallback} onChange={(v) => setF({ ...f, useForScanFallback: v })} label="Use Apify to read pages the official API can't (personal Instagram accounts, all TikTok pages)" />
        </div>
        <div className="flex gap-2">
          <button className="btn-primary" disabled={save.isPending}>Save</button>
          <button type="button" className="btn-outline" disabled={test.isPending || (!token.trim() && !data.has_token)} onClick={() => test.mutate()}>Test token</button>
          {data.has_token && <Badge tone="green">configured</Badge>}
        </div>
      </form>
      <div className="card p-5 lg:col-span-2 self-start text-sm space-y-2">
        <div className="font-semibold">What uses what</div>
        <p><b>Meta's official API (free):</b> reading the profile and latest posts of competitors that are business or creator accounts (Business Discovery). It needs one of your accounts connected with Unified login. Scans pause 2 seconds between pages, and if Meta's rate limit is reached they stop and retry an hour later.</p>
        <p><b>Apify (paid, your account):</b> searching Instagram by keyword or hashtag to find pages for a niche, and reading pages that are personal accounts. Each run is capped at the max cost above, and runs stop once the monthly budget is used.</p>
        <p className="text-muted">Adding competitor usernames by hand never uses Apify. Scan history on the Competitors page shows every run and its cost.</p>
      </div>
    </div>
  );
}
