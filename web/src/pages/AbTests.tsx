import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FlaskConical, Plus, Trash2, Pause, Play, Square, Trophy, ArrowLeft, ExternalLink, Copy, Info } from 'lucide-react';
import { api, timeAgo, TRIGGER_LABELS } from '../lib/api';
import { Badge, Empty, Field, Loading, Modal, PageHeader, Spinner, Tabs, Toggle, useToast } from '../components/ui';
import { MessageEditor, MessageData, cleanMessage, messagePreview } from '../components/MessageEditor';

const GOALS = [
  { id: 'clicks', label: 'Link clicks', short: 'Clicked', hint: 'Share of people who tapped a link button in their version' },
  { id: 'replies', label: 'Replies', short: 'Replied', hint: 'Share of people who wrote back or tapped a button within 24 hours' },
  { id: 'sales', label: 'Sales', short: 'Bought', hint: 'Share of people who paid within 7 days (refunds don\'t count)' },
  { id: 'revenue', label: 'Revenue', short: 'Revenue', hint: 'Money earned per person reached, from sales within 7 days' },
] as const;
const goalLabel = (g: string) => GOALS.find((x) => x.id === g)?.label ?? g;
const COMMENT = ['comment', 'live_comment'];

const pct = (x: number) => `${(x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0)}%`;
function money(x: number, currency?: string | null) {
  const c = currency && currency !== 'mixed' ? currency : '';
  return `${c ? c + ' ' : ''}${x.toFixed(2)}`;
}

function statusBadge(t: any) {
  if (t.status === 'completed') return <Badge tone="gray">ended</Badge>;
  if (t.status === 'paused') return <Badge tone="amber">paused</Badge>;
  return <Badge tone="green">running</Badge>;
}

function verdictTone(state: string) {
  return state === 'winner' ? 'green' : state === 'too_close' ? 'amber' : state === 'ended' ? 'gray' : 'blue';
}

// ------------------------------------------------------------------ list page

export function AbTestsPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const preselect = params.get('new');
  const splitFirst = params.get('split') === '1';
  const [create, setCreate] = useState<boolean>(!!preselect || splitFirst);
  const nav = useNavigate();
  const { data, isLoading } = useQuery({ queryKey: ['ab-tests'], queryFn: () => api.get<any[]>('/ab-tests'), refetchInterval: 30_000 });

  if (id) return <TestDetail id={id} />;
  return (
    <div>
      <PageHeader
        title="A/B tests"
        subtitle="Try two or more versions of a DM, a comment reply or a flow branch. igauto splits people between them and shows which one gets more link clicks, replies and sales."
        actions={<button className="btn-accent" onClick={() => setCreate(true)}><Plus size={15} /> New A/B test</button>}
      />
      {isLoading ? <Loading /> : !data?.length ? (
        <Empty icon={<FlaskConical size={18} />} title="No A/B tests yet">
          Pick an automation, write a second version of its DM or comment reply, and igauto sends each version to part of the people who trigger it.
          You can also test the branches of a Randomizer step in a flow.
        </Empty>
      ) : (
        <div className="space-y-3">
          {data.map((t) => (
            <button key={t.id} onClick={() => nav(`/ab-tests/${t.id}`)} className="card p-4 w-full text-left hover:border-accent/50">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{t.name}</span>
                {statusBadge(t)}
                <span className="text-xs text-muted">
                  {t.kind === 'automation' ? `Automation: ${t.automation_name ?? 'deleted'}` : `Flow: ${t.flow_name ?? 'deleted'} (split step)`}
                  {' · '}{t.variant_count} versions · goal: {goalLabel(t.goal).toLowerCase()}
                </span>
              </div>
              <div className="text-sm mt-1.5 flex items-center gap-2">
                <Badge tone={verdictTone(t.verdict.state)}>{t.reached} reached</Badge>
                <span className="text-muted">{t.verdict.summary}</span>
              </div>
            </button>
          ))}
        </div>
      )}
      {create && (
        <CreateTest
          preselectAutomation={preselect}
          initialKind={splitFirst ? 'flow_split' : 'automation'}
          onClose={() => { setCreate(false); if (preselect || splitFirst) setParams({}, { replace: true }); }}
          onCreated={(tid) => { setCreate(false); nav(`/ab-tests/${tid}`); }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ create

interface VersionDraft {
  name: string;
  weight: number;
  dm: 'same' | 'message' | 'flow';
  message: MessageData;
  flow_id: string;
  replies: 'same' | 'custom';
  public_replies: string[];
}

function newVersion(base: any, weight = 50): VersionDraft {
  const msg: MessageData = base?.config?.message ? JSON.parse(JSON.stringify(base.config.message)) : { text: '' };
  return {
    name: '',
    weight,
    dm: base?.flow_id ? 'flow' : 'message',
    message: msg,
    flow_id: '',
    replies: 'same',
    public_replies: [...(base?.config?.public_replies ?? [''])],
  };
}

function CreateTest({ preselectAutomation, initialKind, onClose, onCreated }: { preselectAutomation: string | null; initialKind: 'automation' | 'flow_split'; onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [kind, setKind] = useState<'automation' | 'flow_split'>(initialKind);
  const autos = useQuery({ queryKey: ['automations', ''], queryFn: () => api.get<any[]>('/automations') });
  const flows = useQuery({ queryKey: ['flows'], queryFn: () => api.get<any[]>('/flows') });
  const [autoId, setAutoId] = useState(preselectAutomation ?? '');
  const auto = (autos.data ?? []).find((a) => a.id === autoId);
  const [aName, setAName] = useState('');
  const [aWeight, setAWeight] = useState(50);
  const [versions, setVersions] = useState<VersionDraft[]>([]);
  const [settings, setSettings] = useState({ name: '', goal: 'clicks', min_sends: 100, confidence: 0.95, auto_apply: false });
  const [flowId, setFlowId] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [branchNames, setBranchNames] = useState<string[]>([]);
  const flow = useQuery({ queryKey: ['flow', flowId], queryFn: () => api.get<any>(`/flows/${flowId}`), enabled: kind === 'flow_split' && !!flowId });
  const splits = (flow.data?.graph?.nodes ?? []).filter((n: any) => n.type === 'randomizer');
  const split = splits.find((n: any) => n.id === nodeId);

  useEffect(() => {
    if (auto) {
      setVersions([newVersion(auto)]);
      setAWeight(50);
      if (!settings.name) setSettings((s) => ({ ...s, goal: COMMENT.includes(auto.trigger_type) && auto.config?.dm_enabled === false ? 'replies' : s.goal }));
    }
  }, [autoId, !!auto]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (splits.length === 1 && !nodeId) setNodeId(splits[0].id);
  }, [flow.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const isComment = auto && COMMENT.includes(auto.trigger_type);
  const dmOn = !auto || !(isComment && auto.config?.dm_enabled === false);
  const repliesOn = isComment && auto.config?.public_reply_enabled;
  const available = (autos.data ?? []).filter((a) => !a.ab_test || a.id === preselectAutomation);

  const setV = (i: number, p: Partial<VersionDraft>) => setVersions((vs) => vs.map((v, j) => (j === i ? { ...v, ...p } : v)));

  const copyFlow = useMutation({
    mutationFn: async (i: number) => {
      const f = await api.post<any>(`/flows/${auto.flow_id}/duplicate`);
      const key = String.fromCharCode(66 + i);
      await api.patch(`/flows/${f.id}`, { name: `${auto.flow_name ?? 'Flow'} (version ${key})` });
      return { i, id: f.id };
    },
    onSuccess: ({ i, id }) => {
      qc.invalidateQueries({ queryKey: ['flows'] });
      setV(i, { flow_id: id });
      toast.ok('Flow copied. Open it to change what this version says, then save it.');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const create = useMutation({
    mutationFn: async () => {
      const base = { name: settings.name.trim() || undefined, goal: settings.goal, min_sends: settings.min_sends, confidence: settings.confidence, auto_apply: settings.auto_apply };
      if (kind === 'flow_split') {
        if (!flowId || !nodeId) throw new Error('Pick the flow and its split step');
        return api.post<any>('/ab-tests', { ...base, flow_id: flowId, node_id: nodeId, variants: branchNames.map((n) => ({ name: n })) });
      }
      if (!auto) throw new Error('Pick an automation');
      const variants: any[] = [{ name: aName.trim() || undefined, weight: aWeight }];
      versions.forEach((v, i) => {
        const key = String.fromCharCode(66 + i);
        const out: any = { name: v.name.trim() || undefined, weight: v.weight };
        if (dmOn && v.dm === 'message') {
          const m = cleanMessage(v.message);
          if (!Object.keys(m).length) throw new Error(`Version ${key}: write its message, or choose "Same as A"`);
          out.message = m;
        }
        if (dmOn && v.dm === 'flow') {
          if (!v.flow_id) throw new Error(`Version ${key}: choose its flow, or choose "Same as A"`);
          out.flow_id = v.flow_id;
        }
        if (repliesOn && v.replies === 'custom') {
          const r = v.public_replies.map((x) => x.trim()).filter(Boolean);
          if (!r.length) throw new Error(`Version ${key}: add at least one public reply`);
          out.public_replies = r;
        }
        variants.push(out);
      });
      return api.post<any>('/ab-tests', { ...base, automation_id: auto.id, variants });
    },
    onSuccess: (t) => {
      qc.invalidateQueries({ queryKey: ['ab-tests'] });
      qc.invalidateQueries({ queryKey: ['automations'] });
      toast.ok('A/B test started');
      onCreated(t.id);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const totalShare = aWeight + versions.reduce((s, v) => s + v.weight, 0);

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title="New A/B test"
      footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={create.isPending} onClick={() => create.mutate()}>{create.isPending ? <Spinner /> : <FlaskConical size={15} />} Start test</button></>}
    >
      <Tabs tabs={[{ id: 'automation', label: 'An automation' }, { id: 'flow_split', label: 'A split step in a flow' }]} value={kind} onChange={(k) => setKind(k as any)} />

      {kind === 'automation' ? (
        <>
          <Field label="Automation" hint="Version A is what the automation sends now. The other versions change its DM (a message or another flow) and, for comment automations, the public reply.">
            <select className="input" value={autoId} onChange={(e) => setAutoId(e.target.value)}>
              <option value="">Choose an automation…</option>
              {available.map((a) => <option key={a.id} value={a.id}>{a.name} ({TRIGGER_LABELS[a.trigger_type]})</option>)}
            </select>
            {(autos.data ?? []).length > available.length && <div className="text-[11px] text-muted mt-1">Automations that already have a test running aren't listed.</div>}
          </Field>

          {auto && (
            <div className="space-y-3 mb-4">
              <div className="border border-line rounded-lg p-3 bg-paper/50">
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <span className="chip bg-ink text-white">A</span>
                  <span className="text-sm font-medium">What it sends now</span>
                  <input className="input max-w-[180px] ml-auto" placeholder="Name (optional)" maxLength={60} value={aName} onChange={(e) => setAName(e.target.value)} aria-label="Name of version A" />
                  <ShareInput value={aWeight} onChange={setAWeight} />
                </div>
                <div className="text-xs text-muted space-y-0.5">
                  {dmOn && <div>DM: {auto.flow_id ? <>flow <Link className="underline" to={`/flows/${auto.flow_id}`} target="_blank">{auto.flow_name}</Link></> : messagePreview(auto.config?.message) || '—'}</div>}
                  {repliesOn && <div>Public reply: {(auto.config?.public_replies ?? []).join(' / ')}</div>}
                </div>
              </div>

              {versions.map((v, i) => {
                const key = String.fromCharCode(66 + i);
                return (
                  <div key={i} className="border border-line rounded-lg p-3">
                    <div className="flex flex-wrap items-center gap-2 mb-3">
                      <span className="chip bg-accent text-white">{key}</span>
                      <span className="text-sm font-medium">Version {key}</span>
                      <input className="input max-w-[180px] ml-auto" placeholder="Name (optional)" maxLength={60} value={v.name} onChange={(e) => setV(i, { name: e.target.value })} aria-label={`Name of version ${key}`} />
                      <ShareInput value={v.weight} onChange={(w) => setV(i, { weight: w })} />
                      <button type="button" className="btn-ghost btn-sm" disabled={versions.length <= 1} onClick={() => setVersions((vs) => vs.filter((_, j) => j !== i))} aria-label={`Remove version ${key}`}><Trash2 size={13} /></button>
                    </div>
                    {dmOn && (
                      <>
                        <div className="label">DM</div>
                        <div className="flex flex-wrap gap-2 mb-3">
                          <button type="button" className={v.dm === 'same' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setV(i, { dm: 'same' })}>Same as A</button>
                          <button type="button" className={v.dm === 'message' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setV(i, { dm: 'message' })}>A different message</button>
                          <button type="button" className={v.dm === 'flow' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setV(i, { dm: 'flow' })}>A different flow</button>
                        </div>
                        {v.dm === 'message' && <div className="border border-line rounded-lg p-3 mb-3"><MessageEditor value={v.message} onChange={(m) => setV(i, { message: m })} /></div>}
                        {v.dm === 'flow' && (
                          <div className="mb-3">
                            <div className="flex flex-wrap gap-2">
                              <select className="input flex-1 min-w-[200px]" value={v.flow_id} onChange={(e) => setV(i, { flow_id: e.target.value })} aria-label={`Flow of version ${key}`}>
                                <option value="">Choose a flow…</option>
                                {(flows.data ?? []).filter((f) => f.id !== auto.flow_id).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                              </select>
                              {auto.flow_id && <button type="button" className="btn-outline" disabled={copyFlow.isPending} onClick={() => copyFlow.mutate(i)}><Copy size={14} /> Copy A's flow</button>}
                              {v.flow_id && <Link className="btn-ghost" to={`/flows/${v.flow_id}`} target="_blank"><ExternalLink size={14} /> Edit</Link>}
                            </div>
                            <div className="text-[11px] text-muted mt-1">Tip: copy A's flow, open it in the new tab, change the wording, save, then come back and start the test.</div>
                          </div>
                        )}
                      </>
                    )}
                    {repliesOn && (
                      <>
                        <div className="label">Public reply to the comment</div>
                        <div className="flex flex-wrap gap-2 mb-2">
                          <button type="button" className={v.replies === 'same' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setV(i, { replies: 'same' })}>Same as A</button>
                          <button type="button" className={v.replies === 'custom' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setV(i, { replies: 'custom' })}>Different replies</button>
                        </div>
                        {v.replies === 'custom' && (
                          <div className="space-y-2">
                            {v.public_replies.map((r, j) => (
                              <div key={j} className="flex gap-2">
                                <input className="input" maxLength={300} value={r} onChange={(e) => setV(i, { public_replies: v.public_replies.map((x, k) => (k === j ? e.target.value : x)) })} aria-label={`Public reply ${j + 1} of version ${key}`} />
                                <button type="button" className="btn-ghost btn-sm" onClick={() => setV(i, { public_replies: v.public_replies.filter((_, k) => k !== j) })} aria-label="Remove reply"><Trash2 size={13} /></button>
                              </div>
                            ))}
                            <button type="button" className="btn-ghost btn-sm text-accent-2" onClick={() => setV(i, { public_replies: [...v.public_replies, ''] })}><Plus size={13} /> Add variation</button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
              {versions.length < 3 && (
                <button type="button" className="btn-ghost btn-sm text-accent-2" onClick={() => setVersions((vs) => [...vs, newVersion(auto, 50)])}><Plus size={13} /> Add version {String.fromCharCode(66 + versions.length)}</button>
              )}
              {totalShare > 0 && <div className="text-[11px] text-muted">New people are split {[aWeight, ...versions.map((v) => v.weight)].map((w, i) => `${String.fromCharCode(65 + i)} ${Math.round((w / totalShare) * 100)}%`).join(', ')}. Each person keeps the version they first got.</div>}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="grid sm:grid-cols-2 gap-x-4">
            <Field label="Flow">
              <select className="input" value={flowId} onChange={(e) => { setFlowId(e.target.value); setNodeId(''); }}>
                <option value="">Choose a flow…</option>
                {(flows.data ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </Field>
            <Field label="Split step">
              <select className="input" value={nodeId} onChange={(e) => setNodeId(e.target.value)} disabled={!splits.length}>
                <option value="">{flowId && flow.data && !splits.length ? 'This flow has no Randomizer step' : 'Choose…'}</option>
                {splits.map((n: any, i: number) => <option key={n.id} value={n.id}>Randomizer {i + 1} ({n.data.branches.length} branches: {n.data.branches.map((b: any) => `${b.weight}%`).join(' / ')})</option>)}
              </select>
            </Field>
          </div>
          {flowId && flow.data && !splits.length && <p className="text-sm text-muted mb-3">Add a Randomizer step to the flow in the <Link className="underline" to={`/flows/${flowId}`}>flow editor</Link>, give each branch its own message, save, then come back.</p>}
          {split && (
            <div className="mb-4">
              <div className="label">Name the branches (optional)</div>
              <div className="grid sm:grid-cols-2 gap-2">
                {split.data.branches.map((b: any, i: number) => (
                  <div key={b.id} className="flex items-center gap-2">
                    <span className="chip bg-ink text-white">{String.fromCharCode(65 + i)}</span>
                    <input className="input" maxLength={60} placeholder={`Branch ${String.fromCharCode(65 + i)} · ${b.weight}%`} value={branchNames[i] ?? ''} onChange={(e) => setBranchNames((n) => { const c = [...n]; c[i] = e.target.value; return c; })} />
                  </div>
                ))}
              </div>
              <div className="text-[11px] text-muted mt-1">The shares come from the Randomizer step. Each person keeps the branch they first got.</div>
            </div>
          )}
        </>
      )}

      <SettingsFields value={settings} onChange={(p) => setSettings((s) => ({ ...s, ...p }))} showName />
      <TrackingNote />
    </Modal>
  );
}

function ShareInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <label className="flex items-center gap-1 text-xs text-muted">
      Share
      <input className="input w-16" type="number" min={0} max={100} value={value} onChange={(e) => onChange(Math.max(0, Math.min(100, Number(e.target.value) || 0)))} />
    </label>
  );
}

function SettingsFields({ value, onChange, showName }: { value: { name?: string; goal: string; min_sends: number; confidence: number; auto_apply: boolean }; onChange: (p: any) => void; showName?: boolean }) {
  return (
    <div className="border-t border-line pt-4 mt-2">
      <div className="grid sm:grid-cols-2 gap-x-4">
        {showName && <Field label="Test name (optional)"><input className="input" maxLength={120} value={value.name ?? ''} onChange={(e) => onChange({ name: e.target.value })} placeholder="Short vs long DM" /></Field>}
        <Field label="Pick the winner by" hint={GOALS.find((g) => g.id === value.goal)?.hint}>
          <select className="input" value={value.goal} onChange={(e) => onChange({ goal: e.target.value })}>
            {GOALS.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
          </select>
        </Field>
        <Field label="People per version before deciding" hint="More people means a more reliable answer. 100 is a good start.">
          <input className="input" type="number" min={10} max={100000} value={value.min_sends} onChange={(e) => onChange({ min_sends: Math.max(10, Number(e.target.value) || 10) })} />
        </Field>
        <Field label="How sure before calling a winner">
          <select className="input" value={value.confidence} onChange={(e) => onChange({ confidence: Number(e.target.value) })}>
            <option value={0.9}>90% (faster)</option>
            <option value={0.95}>95% (recommended)</option>
            <option value={0.99}>99% (strict)</option>
          </select>
        </Field>
      </div>
      <Toggle checked={value.auto_apply} onChange={(v) => onChange({ auto_apply: v })} label="When a winner is clear, send it to everyone and end the test" />
    </div>
  );
}

function TrackingNote() {
  return (
    <div className="text-[11px] text-muted mt-3 flex gap-1.5">
      <Info size={13} className="shrink-0 mt-px" />
      <span>
        Link buttons and cards in test messages go through a short igauto link that counts the tap and opens the real page. Links typed inside the text aren't counted.
        Replies count when the person writes back or taps a button within 24 hours. Sales count when they pay within 7 days (refunds drop out).
      </span>
    </div>
  );
}

// ------------------------------------------------------------------ detail

function TestDetail({ id }: { id: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data: t, isLoading, error } = useQuery({
    queryKey: ['ab-test', id],
    queryFn: () => api.get<any>(`/ab-tests/${id}`),
    refetchInterval: (q) => ((q.state.data as any)?.status === 'running' ? 15_000 : false),
  });
  const [editing, setEditing] = useState(false);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['ab-test', id] });
    qc.invalidateQueries({ queryKey: ['ab-tests'] });
    qc.invalidateQueries({ queryKey: ['automations'] });
  };
  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: any }) => api.post(`/ab-tests/${id}/${path}`, body ?? {}),
    onSuccess: (_r, v) => { refresh(); toast.ok(v.path === 'end' ? (v.body?.variant_id ? 'Version applied and test ended' : 'Test ended') : v.path === 'pause' ? 'Test paused' : 'Test running again'); },
    onError: (e: Error) => toast.error(e.message),
  });
  const del = useMutation({
    mutationFn: () => api.del(`/ab-tests/${id}`),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ab-tests'] }); qc.invalidateQueries({ queryKey: ['automations'] }); nav('/ab-tests'); toast.ok('Test deleted'); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isLoading) return <Loading />;
  if (error || !t) return <div className="card p-4 text-sm">This test doesn't exist. <Link className="underline" to="/ab-tests">Back to A/B tests</Link></div>;

  const r = t.results;
  const goal = GOALS.find((g) => g.id === t.goal)!;
  const open = t.status !== 'completed';
  const contenders = r.variants.filter((v: any) => v.weight > 0 || v.reached > 0);
  const smallest = contenders.length ? Math.min(...contenders.map((v: any) => v.reached)) : 0;
  const progress = Math.min(1, smallest / t.min_sends);
  const goalValue = (v: any) => (t.goal === 'clicks' ? v.click_rate : t.goal === 'replies' ? v.reply_rate : t.goal === 'sales' ? v.sale_rate : v.revenue_per_person);
  const maxGoal = Math.max(...r.variants.map(goalValue), 0);
  const applyVersion = (v: any) => {
    const what = t.kind === 'automation' ? `the automation “${t.automation?.name ?? ''}” will send version ${v.key} to everyone` : `everyone will go down branch ${v.key} of the split step`;
    if (confirm(`End this test? From now on ${what}.`)) act.mutate({ path: 'end', body: { variant_id: v.id } });
  };

  return (
    <div>
      <Link to="/ab-tests" className="text-sm text-muted hover:text-ink inline-flex items-center gap-1 mb-3"><ArrowLeft size={14} /> A/B tests</Link>
      <PageHeader
        title={t.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            {statusBadge(t)}
            {t.kind === 'automation'
              ? (t.automation ? <span>Automation <Link className="underline" to="/automations">{t.automation.name}</Link> ({TRIGGER_LABELS[t.automation.trigger_type]})</span> : <span>The automation was deleted</span>)
              : (t.flow ? <span>Split step in flow <Link className="underline" to={`/flows/${t.flow.id}`}>{t.flow.name}</Link>{t.node_exists ? '' : ' (step removed)'}</span> : <span>The flow was deleted</span>)}
            <span className="text-muted">· started {timeAgo(t.started_at)}</span>
          </span>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {open && t.status === 'running' && <button className="btn-outline" onClick={() => act.mutate({ path: 'pause' })}><Pause size={14} /> Pause</button>}
            {open && t.status === 'paused' && <button className="btn-outline" onClick={() => act.mutate({ path: 'resume' })}><Play size={14} /> Resume</button>}
            {open && <button className="btn-outline" onClick={() => setEditing(true)}>Settings</button>}
            {open && <button className="btn-outline" onClick={() => confirm('End this test without changing anything? Version A stays as it is.') && act.mutate({ path: 'end' })}><Square size={14} /> End</button>}
            <button className="btn-danger" onClick={() => confirm('Delete this test and its results? The automation or flow stays as it is.') && del.mutate()} aria-label="Delete test"><Trash2 size={14} /></button>
          </div>
        }
      />

      <div className={`card p-4 mb-4 ${r.verdict.state === 'winner' ? 'border-green-300 bg-green-50/60' : ''}`}>
        <div className="flex items-start gap-3">
          {r.verdict.state === 'winner' ? <Trophy size={20} className="text-ok shrink-0 mt-0.5" /> : <FlaskConical size={20} className="text-muted shrink-0 mt-0.5" />}
          <div className="flex-1">
            <div className="font-medium">{r.verdict.summary}</div>
            {t.status === 'completed' && t.end_reason && <div className="text-sm text-muted mt-0.5">{t.end_reason}{t.completed_at ? ` · ${timeAgo(t.completed_at)}` : ''}</div>}
            {t.status === 'paused' && <div className="text-sm text-muted mt-0.5">While paused, new people get {t.kind === 'automation' ? 'version A' : 'a random branch'} and nobody is added to the test.</div>}
            {open && (
              <div className="mt-3">
                <div className="flex justify-between text-xs text-muted mb-1"><span>Smallest version: {smallest} of {t.min_sends} people</span><span>Goal: {goal.label.toLowerCase()} · {Math.round(t.confidence * 100)}% sure{t.auto_apply ? ' · applies the winner automatically' : ''}</span></div>
                <div className="h-1.5 rounded-full bg-line overflow-hidden"><div className="h-full bg-accent" style={{ width: `${progress * 100}%` }} /></div>
              </div>
            )}
          </div>
          {open && r.verdict.state === 'winner' && r.verdict.leader_variant_id && (
            <button className="btn-accent" onClick={() => applyVersion(r.variants.find((v: any) => v.id === r.verdict.leader_variant_id))}>Use {r.verdict.leader_key} for everyone</button>
          )}
        </div>
      </div>

      <div className="card overflow-x-auto mb-4">
        <table className="w-full">
          <thead>
            <tr>
              <th className="th">Version</th>
              <th className="th text-right">Reached</th>
              <th className={`th text-right ${t.goal === 'clicks' ? 'text-ink' : ''}`}>Clicked</th>
              <th className={`th text-right ${t.goal === 'replies' ? 'text-ink' : ''}`}>Replied</th>
              <th className={`th text-right ${t.goal === 'sales' ? 'text-ink' : ''}`}>Bought</th>
              <th className={`th text-right ${t.goal === 'revenue' ? 'text-ink' : ''}`}>Revenue</th>
              <th className="th">{goal.label}</th>
              <th className="th" />
            </tr>
          </thead>
          <tbody>
            {r.variants.map((v: any) => {
              const val = goalValue(v);
              const isWinner = t.winner_variant_id === v.id;
              return (
                <tr key={v.id} className={v.is_leader ? 'bg-accent-soft/40' : ''}>
                  <td className="td">
                    <div className="flex items-center gap-2">
                      <span className={`chip ${v.is_leader ? 'bg-accent text-white' : 'bg-ink text-white'}`}>{v.key}</span>
                      <span className="font-medium">{v.name || (t.kind === 'automation' && v.key === 'A' ? 'Current' : `Version ${v.key}`)}</span>
                      {isWinner && <Badge tone="green">applied</Badge>}
                    </div>
                    <div className="text-[11px] text-muted mt-0.5">{t.kind === 'automation' ? `${v.weight}% of new people` : 'share set in the flow'}{v.assigned > v.reached ? ` · ${v.assigned - v.reached} not reached yet` : ''}</div>
                  </td>
                  <td className="td text-right tabular-nums">{v.reached}</td>
                  <td className="td text-right tabular-nums">{v.clicked}<div className="text-[11px] text-muted">{pct(v.click_rate)}</div></td>
                  <td className="td text-right tabular-nums">{v.replied}<div className="text-[11px] text-muted">{pct(v.reply_rate)}</div></td>
                  <td className="td text-right tabular-nums">{v.buyers}<div className="text-[11px] text-muted">{pct(v.sale_rate)}</div></td>
                  <td className="td text-right tabular-nums">{money(v.revenue, r.currency)}<div className="text-[11px] text-muted">{money(v.revenue_per_person, r.currency)} / person</div></td>
                  <td className="td min-w-[160px]">
                    <div className="h-2 rounded-full bg-line overflow-hidden"><div className={`h-full ${v.is_leader ? 'bg-accent' : 'bg-ink/40'}`} style={{ width: `${maxGoal ? (val / maxGoal) * 100 : 0}%` }} /></div>
                    <div className="text-[11px] text-muted mt-1">
                      {t.goal === 'revenue' ? money(val, r.currency) : pct(val)}
                      {v.leader_beats_this != null && ` · leader is ${Math.round(v.leader_beats_this * 100)}% sure to beat it`}
                      {v.is_leader && ' · leading'}
                    </div>
                  </td>
                  <td className="td text-right">
                    {open && (t.kind === 'flow_split' ? t.node_exists : !!t.automation) && <button className="btn-outline btn-sm" onClick={() => applyVersion(v)}>Use this</button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="grid md:grid-cols-2 gap-3 mb-4">
        {t.variants.map((v: any) => (
          <div key={v.id} className="card p-3">
            <div className="flex items-center gap-2 mb-2"><span className="chip bg-ink text-white">{v.key}</span><span className="text-sm font-medium">What it sends</span></div>
            <VersionContent t={t} v={v} />
          </div>
        ))}
      </div>
      <TrackingNote />
      {editing && <EditSettings t={t} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); refresh(); }} />}
    </div>
  );
}

function VersionContent({ t, v }: { t: any; v: any }) {
  if (t.kind === 'flow_split') {
    return <div className="text-sm text-muted">Branch {v.key} of the Randomizer step. {t.flow && <Link className="underline" to={`/flows/${t.flow.id}`}>Open the flow</Link>} to see its messages.</div>;
  }
  const a = t.automation;
  const isComment = a && COMMENT.includes(a.trigger_type);
  const dm = v.flow_id
    ? <>flow <Link className="underline" to={`/flows/${v.flow_id}`}>{v.flow_name ?? 'deleted flow'}</Link></>
    : v.message
      ? messagePreview(v.message)
      : a?.flow_id
        ? <>same as the automation (flow <Link className="underline" to={`/flows/${a.flow_id}`}>{a.flow_name}</Link>)</>
        : <>same as the automation{a?.config?.message ? `: ${messagePreview(a.config.message)}` : ''}</>;
  return (
    <div className="text-sm space-y-1">
      {!(isComment && a?.config?.dm_enabled === false) && <div><span className="text-muted">DM: </span>{dm}</div>}
      {isComment && a?.config?.public_reply_enabled && (
        <div><span className="text-muted">Public reply: </span>{(v.public_replies ?? a.config.public_replies ?? []).join(' / ')}{!v.public_replies && ' (same as the automation)'}</div>
      )}
    </div>
  );
}

function EditSettings({ t, onClose, onSaved }: { t: any; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [s, setS] = useState({ name: t.name, goal: t.goal, min_sends: t.min_sends, confidence: t.confidence, auto_apply: t.auto_apply });
  const [vs, setVs] = useState(t.variants.map((v: any) => ({ id: v.id, key: v.key, name: v.name, weight: v.weight })));
  const save = useMutation({
    mutationFn: () => api.patch(`/ab-tests/${t.id}`, { ...s, name: s.name.trim() || t.name, variants: vs.map((v: any) => ({ id: v.id, name: v.name, ...(t.kind === 'automation' ? { weight: v.weight } : {}) })) }),
    onSuccess: () => { toast.ok('Test updated'); onSaved(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const total = useMemo(() => vs.reduce((x: number, v: any) => x + v.weight, 0), [vs]);
  return (
    <Modal open onClose={onClose} title="Test settings" footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={save.isPending} onClick={() => save.mutate()}>Save</button></>}>
      <div className="label">Versions</div>
      <div className="space-y-2 mb-2">
        {vs.map((v: any, i: number) => (
          <div key={v.id} className="flex items-center gap-2">
            <span className="chip bg-ink text-white">{v.key}</span>
            <input className="input" maxLength={60} placeholder="Name" value={v.name} onChange={(e) => setVs(vs.map((x: any, j: number) => (j === i ? { ...x, name: e.target.value } : x)))} aria-label={`Name of version ${v.key}`} />
            {t.kind === 'automation' && <ShareInput value={v.weight} onChange={(w) => setVs(vs.map((x: any, j: number) => (j === i ? { ...x, weight: w } : x)))} />}
          </div>
        ))}
      </div>
      {t.kind === 'automation' && total === 0 && <p className="text-xs text-bad mb-2">At least one version needs a share above 0.</p>}
      <p className="text-[11px] text-muted mb-3">What each version sends can't change once people got it, so the results stay fair. To try new wording, end this test and start a new one.</p>
      <SettingsFields value={s} onChange={(p) => setS((x: any) => ({ ...x, ...p }))} showName />
    </Modal>
  );
}
