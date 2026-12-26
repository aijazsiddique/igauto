import { useCallback, useEffect, useMemo, useState, memo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ReactFlow, ReactFlowProvider, Background, Controls, MiniMap, Handle, Position, addEdge, useEdgesState, useNodesState, useReactFlow,
  type Node, type Edge, type NodeProps, type Connection,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ArrowLeft, Save, MessageSquare, GitFork, Zap, Timer, TextCursorInput, Shuffle, CornerDownRight, Webhook, Flag, Trash2, Plus, Play, BarChart3, ShoppingCart } from 'lucide-react';
import { api, uid } from '../lib/api';
import { Loading, Spinner, useToast, TagInput } from '../components/ui';
import { MessageEditor, cleanMessage } from '../components/MessageEditor';

type NType = 'start' | 'message' | 'condition' | 'action' | 'delay' | 'input' | 'randomizer' | 'goto' | 'webhook' | 'checkout' | 'end';

const META: Record<NType, { label: string; color: string; icon: any }> = {
  start: { label: 'Start', color: '#138a52', icon: Play },
  message: { label: 'Send message', color: '#ff5a36', icon: MessageSquare },
  condition: { label: 'Condition', color: '#6b46c1', icon: GitFork },
  action: { label: 'Actions', color: '#2b6cb0', icon: Zap },
  delay: { label: 'Delay', color: '#b7791f', icon: Timer },
  input: { label: 'Ask a question', color: '#c05621', icon: TextCursorInput },
  randomizer: { label: 'Randomizer', color: '#2c7a7b', icon: Shuffle },
  goto: { label: 'Go to flow', color: '#4a5568', icon: CornerDownRight },
  webhook: { label: 'Webhook / AI', color: '#805ad5', icon: Webhook },
  checkout: { label: 'Checkout link', color: '#0f766e', icon: ShoppingCart },
  end: { label: 'End', color: '#6b6a72', icon: Flag },
};

const DEFAULT_DATA: Record<NType, () => any> = {
  start: () => ({}),
  message: () => ({ text: '' }),
  condition: () => ({ match: 'all', rules: [{ field: 'tag', op: 'has', value: '' }] }),
  action: () => ({ actions: [{ type: 'add_tag', tag: '' }] }),
  delay: () => ({ seconds: 3600 }),
  input: () => ({ text: 'What is your email?', field_key: 'email', validation: 'email' }),
  randomizer: () => ({ branches: [{ id: 'a', weight: 50 }, { id: 'b', weight: 50 }] }),
  goto: () => ({ flow_id: '' }),
  webhook: () => ({ url: '', method: 'POST' }),
  checkout: () => ({ product_id: '', text: '', button_title: 'Buy now' }),
  end: () => ({}),
};

/** Output handles of a node, with labels */
export function handlesOf(type: NType, data: any): { id: string; label: string }[] {
  switch (type) {
    case 'start': return [{ id: 'next', label: '' }];
    case 'message': {
      const out: { id: string; label: string }[] = [];
      for (const b of data.buttons ?? []) if (b.type === 'postback') out.push({ id: `btn:${b.id}`, label: b.title || 'Button' });
      for (const c of data.cards ?? []) for (const b of c.buttons ?? []) if (b.type === 'postback') out.push({ id: `btn:${b.id}`, label: `${c.title || 'Card'} › ${b.title || 'Button'}` });
      if (!(data.buttons ?? []).length) for (const q of data.quick_replies ?? []) out.push({ id: `qr:${q.id}`, label: `↩ ${q.title || 'Quick reply'}` });
      out.push({ id: 'next', label: 'Then' });
      return out;
    }
    case 'condition': return [{ id: 'true', label: 'Yes' }, { id: 'false', label: 'No' }];
    case 'randomizer': return (data.branches ?? []).map((b: any, i: number) => ({ id: `r:${b.id}`, label: `${String.fromCharCode(65 + i)} · ${b.weight}%` }));
    case 'webhook': return [{ id: 'next', label: 'Success' }, { id: 'error', label: 'Error' }];
    case 'goto':
    case 'end': return [];
    default: return [{ id: 'next', label: '' }];
  }
}

function summary(type: NType, d: any, flows: any[]): string {
  switch (type) {
    case 'message': return [d.media?.length ? `🖼 ${d.media.length}` : '', d.cards?.length ? `🃏 ${d.cards.length} cards` : '', d.text ?? ''].filter(Boolean).join(' ') || '⚠ Empty message (skipped until you add content)';
    case 'condition': return (d.rules ?? []).map((r: any) => `${r.field === 'custom_field' ? r.key : r.field} ${r.op.replace('_', ' ')} ${r.value ?? ''}`).join(d.match === 'any' ? ' OR ' : ' AND ') || 'No rules';
    case 'action': return (d.actions ?? []).map((a: any) => `${a.type.replace('_', ' ')} ${a.tag ?? a.key ?? ''}`).join(', ');
    case 'delay': return fmtSeconds(d.seconds);
    case 'input': return `${d.text} → {{field.${d.field_key}}}`;
    case 'goto': return flows.find((f) => f.id === d.flow_id)?.name ?? '⚠ Choose a flow (ends here until set)';
    case 'webhook': return d.url || '⚠ Add a URL (follows the Error path until set)';
    case 'checkout': return d.product_id ? `💳 ${d.text || 'Personal checkout link'} [${d.button_title || 'Buy now'}]` : '⚠ Choose a product (skipped until set)';
    case 'start': return 'Flow starts here';
    default: return '';
  }
}

function fmtSeconds(s: number) {
  if (s % 86400 === 0) return `${s / 86400} day(s)`;
  if (s % 3600 === 0) return `${s / 3600} hour(s)`;
  if (s % 60 === 0) return `${s / 60} minute(s)`;
  return `${s} seconds`;
}

const FlowNode = memo(function FlowNode({ data, type, selected }: NodeProps) {
  const t = type as NType;
  const m = META[t];
  const handles = handlesOf(t, data.d);
  const clicks: Record<string, number> = (data as any).clicks ?? {};
  return (
    <div className={`bg-white rounded-xl shadow-sm border-2 w-[240px] text-left ${selected ? 'border-ink' : 'border-transparent'}`} style={{ boxShadow: '0 1px 3px rgba(0,0,0,.12)' }}>
      {t !== 'start' && <Handle type="target" position={Position.Left} style={{ background: '#16161a', top: 22 }} />}
      <div className="flex items-center gap-1.5 px-3 py-2 rounded-t-[10px] text-white text-xs font-semibold" style={{ background: m.color }}>
        <m.icon size={13} /> {m.label}
      </div>
      <div className="px-3 py-2 text-xs text-ink/80 line-clamp-4 whitespace-pre-wrap break-words">{summary(t, data.d, (data as any).flows ?? [])}</div>
      {handles.length > 0 && (
        <div className="border-t border-line">
          {handles.map((h) => (
            <div key={h.id} className="relative px-3 py-1.5 text-[11px] text-right text-muted border-b border-line/50 last:border-0">
              {h.label || 'Next'}
              {clicks[h.id] != null && <span className="ml-1 chip bg-accent-soft text-accent-2">{clicks[h.id]}</span>}
              <Handle type="source" id={h.id} position={Position.Right} style={{ background: m.color, right: -6 }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const nodeTypes = Object.fromEntries(Object.keys(META).map((k) => [k, FlowNode]));

function toRf(graph: any): { nodes: Node[]; edges: Edge[] } {
  return {
    nodes: (graph.nodes ?? []).map((n: any, i: number) => ({ id: n.id, type: n.type, position: n.position ?? { x: i * 300, y: 100 }, data: { d: n.data ?? {} } })),
    edges: (graph.edges ?? []).map((e: any, i: number) => ({ id: e.id ?? `e${i}`, source: e.source, sourceHandle: e.sourceHandle ?? 'next', target: e.target, animated: false })),
  };
}

export function FlowEditorPage() {
  return (
    <ReactFlowProvider>
      <Editor />
    </ReactFlowProvider>
  );
}

function Editor() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const rf = useReactFlow();
  const flow = useQuery({ queryKey: ['flow', id], queryFn: () => api.get(`/flows/${id}`) });
  const flows = useQuery({ queryKey: ['flows'], queryFn: () => api.get<any[]>('/flows') });
  const [showStats, setShowStats] = useState(false);
  const stats = useQuery({ queryKey: ['flow-stats', id], queryFn: () => api.get(`/flows/${id}/stats`), enabled: showStats });
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [name, setName] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (!flow.data) return;
    const g = toRf(flow.data.graph);
    setNodes(g.nodes);
    setEdges(g.edges);
    setName(flow.data.name);
    setDirty(false);
  }, [flow.data, setNodes, setEdges]);

  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  // decorate nodes with flows list & click stats
  const decorated = useMemo(() => {
    const clicks: Record<string, Record<string, number>> = {};
    if (showStats) for (const c of stats.data?.clicks ?? []) (clicks[c.node_id] ??= {})[c.handle] = c.clicks;
    return nodes.map((n) => ({ ...n, data: { ...n.data, flows: flows.data ?? [], clicks: clicks[n.id] } }));
  }, [nodes, flows.data, stats.data, showStats]);

  const onConnect = useCallback(
    (c: Connection) => {
      setEdges((eds) => addEdge({ ...c, id: uid('e') }, eds.filter((e) => !(e.source === c.source && (e.sourceHandle ?? 'next') === (c.sourceHandle ?? 'next')))));
      setDirty(true);
    },
    [setEdges],
  );

  const addNode = (type: NType) => {
    const nid = uid(type.slice(0, 3));
    const from = nodes.find((n) => n.id === selectedId) ?? null;
    let position: { x: number; y: number };
    if (from) {
      // Place to the right of the selected step, below anything already there
      const x = from.position.x + 300;
      const taken = nodes.filter((n) => Math.abs(n.position.x - x) < 200).map((n) => n.position.y);
      let y = from.position.y;
      while (taken.some((ty) => Math.abs(ty - y) < 140)) y += 160;
      position = { x, y };
    } else {
      const center = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
      const maxX = nodes.length ? Math.max(...nodes.map((n) => n.position.x)) : center.x - 420;
      position = { x: maxX + 300, y: center.y - 60 };
    }
    setNodes((ns) => [...ns, { id: nid, type, position, data: { d: DEFAULT_DATA[type]() } }]);
    // Connect the selected step's first free output to the new step
    if (from) {
      const used = new Set(edges.filter((e) => e.source === from.id).map((e) => e.sourceHandle ?? 'next'));
      const free = handlesOf(from.type as NType, (from.data as any).d).find((h) => !used.has(h.id));
      if (free) setEdges((es) => [...es, { id: uid('e'), source: from.id, sourceHandle: free.id, target: nid }]);
    }
    setSelectedId(nid);
    setDirty(true);
  };

  const updateData = (nid: string, d: any) => {
    setNodes((ns) => ns.map((n) => (n.id === nid ? { ...n, data: { ...n.data, d } } : n)));
    setDirty(true);
  };

  const deleteNode = (nid: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== nid));
    setEdges((es) => es.filter((e) => e.source !== nid && e.target !== nid));
    setSelectedId(null);
    setDirty(true);
  };

  const save = async () => {
    const badHook = nodes.find((n) => n.type === 'webhook' && (n.data as any).d?.url && !/^https?:\/\/[^\s/]+\.[^\s]+/.test((n.data as any).d.url));
    if (badHook) {
      setSelectedId(badHook.id);
      toast.error('The Webhook / AI step needs a full URL like https://your-n8n.com/webhook/…, or leave it empty for now.');
      return;
    }
    setSaving(true);
    try {
      const outNodes = nodes.map((n) => {
        let d = (n.data as any).d;
        if (n.type === 'message') d = cleanMessage(d);
        return { id: n.id, type: n.type, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, data: d };
      });
      const valid = new Map(outNodes.map((n) => [n.id, new Set(handlesOf(n.type as NType, n.data).map((h) => h.id))]));
      const outEdges = edges
        .filter((e) => valid.get(e.source)?.has(e.sourceHandle ?? 'next') && valid.has(e.target))
        .map((e) => ({ id: e.id, source: e.source, sourceHandle: e.sourceHandle ?? 'next', target: e.target }));
      const saved = await api.put(`/flows/${id}`, { name, graph: { nodes: outNodes, edges: outEdges } });
      qc.setQueryData(['flow', id], saved);
      qc.invalidateQueries({ queryKey: ['flows'] });
      setDirty(false);
      toast.ok('Flow saved');
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (flow.isLoading) return <Loading />;
  if (flow.error) return <div className="p-8 text-bad">{(flow.error as Error).message}</div>;
  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-2 px-4 py-2.5 bg-white border-b border-line flex-wrap">
        <Link to="/flows" className="btn-ghost btn-sm" aria-label="Back to flows"><ArrowLeft size={16} /></Link>
        <input className="font-semibold text-base bg-transparent outline-none border-b border-transparent focus:border-line px-1 min-w-0 w-64" value={name} onChange={(e) => { setName(e.target.value); setDirty(true); }} aria-label="Flow name" />
        {dirty && <span className="text-xs text-warn">Unsaved changes</span>}
        <div className="ml-auto flex items-center gap-1 flex-wrap">
          {(['message', 'input', 'condition', 'action', 'delay', 'randomizer', 'checkout', 'webhook', 'goto', 'end'] as NType[]).map((t) => {
            const M = META[t];
            return (
              <button key={t} className="btn-ghost btn-sm" onClick={() => addNode(t)} title={`Add ${M.label}`}>
                <M.icon size={14} style={{ color: M.color }} /> <span className="hidden xl:inline">{M.label}</span>
              </button>
            );
          })}
          <button className={showStats ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => setShowStats(!showStats)} title="Show button clicks"><BarChart3 size={14} /></button>
          <button className="btn-accent btn-sm" onClick={save} disabled={saving}>{saving ? <Spinner /> : <Save size={14} />} Save</button>
        </div>
      </div>
      {showStats && stats.data && (
        <div className="px-4 py-1.5 text-xs bg-accent-soft border-b border-line flex gap-4">
          <span>{stats.data.runs} runs</span><span>{stats.data.completed} completed</span><span>{stats.data.waiting} waiting</span><span>{stats.data.failed} failed</span><span>{stats.data.messages_sent} messages sent</span>
        </div>
      )}
      <div className="flex-1 flex min-h-0">
        <div className="flex-1 min-w-0">
          <ReactFlow
            nodes={decorated}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={(c) => { onNodesChange(c); if (c.toArray().some((x) => x.type === 'position' || x.type === 'remove')) setDirty(true); }}
            onEdgesChange={(c) => { onEdgesChange(c); if (c.toArray().some((x) => x.type === 'remove')) setDirty(true); }}
            onConnect={onConnect}
            onNodeClick={(_, n) => setSelectedId(n.id)}
            onPaneClick={() => setSelectedId(null)}
            fitView
            fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
            defaultEdgeOptions={{ style: { strokeWidth: 2, stroke: '#9b98a0' } }}
            deleteKeyCode={['Delete']}
          >
            <Background gap={20} color="#e2ded6" />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable nodeColor={(n) => META[n.type as NType]?.color ?? '#999'} />
          </ReactFlow>
        </div>
        {selected && (
          <aside className="w-[400px] max-w-[90vw] shrink-0 border-l border-line bg-white overflow-y-auto">
            <div className="flex items-center justify-between px-4 py-3 border-b border-line sticky top-0 bg-white z-10">
              <div className="font-semibold text-sm flex items-center gap-1.5">
                {(() => { const M = META[selected.type as NType]; return <><M.icon size={14} style={{ color: M.color }} /> {M.label}</>; })()}
              </div>
              <div className="flex gap-1">
                {selected.type !== 'start' && <button className="btn-ghost btn-sm text-bad" onClick={() => deleteNode(selected.id)}><Trash2 size={14} /> Delete</button>}
                <button className="btn-ghost btn-sm" onClick={() => setSelectedId(null)}>Close</button>
              </div>
            </div>
            <div className="p-4">
              <NodeForm type={selected.type as NType} data={(selected.data as any).d} onChange={(d) => updateData(selected.id, d)} flows={(flows.data ?? []).filter((f) => f.id !== id)} />
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

const RULE_FIELDS = [
  { id: 'tag', label: 'Tag', ops: ['has', 'not_has'] },
  { id: 'custom_field', label: 'Custom field', ops: ['eq', 'neq', 'contains', 'not_contains', 'gt', 'lt', 'is_set', 'not_set'] },
  { id: 'is_follower', label: 'Follows your account', ops: ['is_true', 'is_false'] },
  { id: 'is_following', label: 'You follow them', ops: ['is_true', 'is_false'] },
  { id: 'username', label: 'Username', ops: ['eq', 'neq', 'contains'] },
  { id: 'subscribed', label: 'Subscribed', ops: ['is_true', 'is_false'] },
  { id: 'in_window', label: 'Inside 24h window', ops: ['is_true', 'is_false'] },
];
const OP_LABEL: Record<string, string> = { has: 'has', not_has: 'does not have', eq: 'is', neq: 'is not', contains: 'contains', not_contains: 'does not contain', gt: '>', lt: '<', is_set: 'is set', not_set: 'is empty', is_true: 'yes', is_false: 'no' };

const ACTIONS = [
  { id: 'add_tag', label: 'Add tag' },
  { id: 'remove_tag', label: 'Remove tag' },
  { id: 'set_field', label: 'Set custom field' },
  { id: 'clear_field', label: 'Clear custom field' },
  { id: 'subscribe', label: 'Subscribe to broadcasts' },
  { id: 'unsubscribe', label: 'Unsubscribe from broadcasts' },
  { id: 'pause_automation', label: 'Pause automations (live chat)' },
  { id: 'resume_automation', label: 'Resume automations' },
  { id: 'notify', label: 'Notify (outgoing webhook)' },
];

function NodeForm({ type, data, onChange, flows }: { type: NType; data: any; onChange: (d: any) => void; flows: any[] }) {
  const set = (p: any) => onChange({ ...data, ...p });
  switch (type) {
    case 'start':
      return <p className="text-sm text-muted">The flow starts here. Connect it to the first step.</p>;
    case 'end':
      return <p className="text-sm text-muted">Ends the flow.</p>;
    case 'message':
      return (
        <>
          <MessageEditor value={data} onChange={onChange} allowPostback compact />
          <p className="text-[11px] text-muted mt-4">“Then” continues straight away. Each “Next step” button and quick reply gets its own output to connect. When this message is the private reply to a comment, the flow waits for a tap.</p>
        </>
      );
    case 'condition':
      return (
        <div className="space-y-3">
          <select className="input" value={data.match} onChange={(e) => set({ match: e.target.value })} aria-label="Match">
            <option value="all">All rules must match</option>
            <option value="any">Any rule matches</option>
          </select>
          {(data.rules ?? []).map((r: any, i: number) => {
            const F = RULE_FIELDS.find((f) => f.id === r.field) ?? RULE_FIELDS[0];
            const upd = (p: any) => set({ rules: data.rules.map((x: any, j: number) => (j === i ? { ...x, ...p } : x)) });
            return (
              <div key={i} className="border border-line rounded-lg p-2.5 space-y-2">
                <div className="flex gap-2">
                  <select className="input" value={r.field} onChange={(e) => { const nf = RULE_FIELDS.find((f) => f.id === e.target.value)!; upd({ field: nf.id, op: nf.ops[0] }); }} aria-label="Field">
                    {RULE_FIELDS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                  </select>
                  <button className="btn-ghost btn-sm" onClick={() => set({ rules: data.rules.filter((_: any, j: number) => j !== i) })} aria-label="Remove rule"><Trash2 size={13} /></button>
                </div>
                <div className="flex gap-2">
                  {r.field === 'custom_field' && <input className="input font-mono" placeholder="field key" value={r.key ?? ''} onChange={(e) => upd({ key: e.target.value })} />}
                  <select className="input" value={r.op} onChange={(e) => upd({ op: e.target.value })} aria-label="Operator">
                    {F.ops.map((o) => <option key={o} value={o}>{OP_LABEL[o]}</option>)}
                  </select>
                  {!['is_true', 'is_false', 'is_set', 'not_set'].includes(r.op) && <input className="input" placeholder={r.field === 'tag' ? 'tag name' : 'value'} value={r.value ?? ''} onChange={(e) => upd({ value: e.target.value })} />}
                </div>
              </div>
            );
          })}
          <button className="btn-ghost btn-sm text-accent-2" onClick={() => set({ rules: [...(data.rules ?? []), { field: 'tag', op: 'has', value: '' }] })}><Plus size={13} /> Add rule</button>
          <p className="text-[11px] text-muted">“Follows your account” is checked live with Instagram when the step runs.</p>
        </div>
      );
    case 'action':
      return (
        <div className="space-y-3">
          {(data.actions ?? []).map((a: any, i: number) => {
            const upd = (p: any) => set({ actions: data.actions.map((x: any, j: number) => (j === i ? { ...x, ...p } : x)) });
            return (
              <div key={i} className="border border-line rounded-lg p-2.5 space-y-2">
                <div className="flex gap-2">
                  <select className="input" value={a.type} onChange={(e) => upd({ type: e.target.value })} aria-label="Action">
                    {ACTIONS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                  </select>
                  <button className="btn-ghost btn-sm" onClick={() => set({ actions: data.actions.filter((_: any, j: number) => j !== i) })} aria-label="Remove action"><Trash2 size={13} /></button>
                </div>
                {['add_tag', 'remove_tag'].includes(a.type) && <input className="input" placeholder="tag" value={a.tag ?? ''} onChange={(e) => upd({ tag: e.target.value })} />}
                {['set_field', 'clear_field'].includes(a.type) && <input className="input font-mono" placeholder="field key" value={a.key ?? ''} onChange={(e) => upd({ key: e.target.value })} />}
                {a.type === 'set_field' && <input className="input" placeholder="value (supports {{username}}, {{last_input}})" value={a.value ?? ''} onChange={(e) => upd({ value: e.target.value })} />}
                {a.type === 'pause_automation' && <input className="input" type="number" min={1} placeholder="minutes" value={a.minutes ?? 60} onChange={(e) => upd({ minutes: Number(e.target.value) })} />}
                {a.type === 'notify' && <input className="input" placeholder="Message for your webhook" value={a.value ?? ''} onChange={(e) => upd({ value: e.target.value })} />}
              </div>
            );
          })}
          <button className="btn-ghost btn-sm text-accent-2" onClick={() => set({ actions: [...(data.actions ?? []), { type: 'add_tag', tag: '' }] })}><Plus size={13} /> Add action</button>
        </div>
      );
    case 'delay': {
      const units = [{ s: 86400, l: 'days' }, { s: 3600, l: 'hours' }, { s: 60, l: 'minutes' }, { s: 1, l: 'seconds' }];
      const u = units.find((x) => data.seconds % x.s === 0) ?? units[3];
      return (
        <div>
          <div className="flex gap-2">
            <input className="input" type="number" min={1} value={data.seconds / u.s} onChange={(e) => set({ seconds: Math.max(1, Math.round(Number(e.target.value) * u.s)) })} aria-label="Amount" />
            <select className="input" value={u.s} onChange={(e) => set({ seconds: Math.max(1, Math.round((data.seconds / u.s) * Number(e.target.value))) })} aria-label="Unit">
              {units.map((x) => <option key={x.s} value={x.s}>{x.l}</option>)}
            </select>
          </div>
          <p className="text-[11px] text-muted mt-2">Messages after the delay are only delivered if the person wrote to you in the last 24 hours (Instagram rule).</p>
        </div>
      );
    }
    case 'input':
      return (
        <div className="space-y-3">
          <div><span className="label">Question</span><textarea className="input" rows={3} value={data.text} onChange={(e) => set({ text: e.target.value })} /></div>
          <div><span className="label">Save answer to field</span><input className="input font-mono" value={data.field_key} onChange={(e) => set({ field_key: e.target.value.replace(/[^\w]/g, '') })} /></div>
          <div>
            <span className="label">Expect</span>
            <select className="input" value={data.validation} onChange={(e) => set({ validation: e.target.value })}>
              <option value="any">Any text</option><option value="email">Email</option><option value="phone">Phone number</option><option value="number">Number</option><option value="url">Link</option>
            </select>
          </div>
          <div><span className="label">If the answer is not valid, say</span><input className="input" value={data.invalid_text ?? ''} onChange={(e) => set({ invalid_text: e.target.value })} placeholder="Sorry, that does not look right. Try again?" /></div>
          <div>
            <span className="label">Suggested answers (optional quick replies)</span>
            <TagInput value={(data.quick_replies ?? []).map((q: any) => q.title)} onChange={(v) => set({ quick_replies: v.map((title) => ({ id: uid('q'), title })) })} placeholder="Yes, No" />
          </div>
        </div>
      );
    case 'randomizer':
      return (
        <div className="space-y-2">
          {(data.branches ?? []).map((b: any, i: number) => (
            <div key={b.id} className="flex gap-2 items-center">
              <span className="w-6 text-sm font-medium">{String.fromCharCode(65 + i)}</span>
              <input className="input" type="number" min={0} max={100} value={b.weight} onChange={(e) => set({ branches: data.branches.map((x: any, j: number) => (j === i ? { ...x, weight: Number(e.target.value) } : x)) })} aria-label="Weight" />
              <span className="text-sm text-muted">%</span>
              <button className="btn-ghost btn-sm" disabled={data.branches.length <= 1} onClick={() => set({ branches: data.branches.filter((_: any, j: number) => j !== i) })} aria-label="Remove branch"><Trash2 size={13} /></button>
            </div>
          ))}
          {(data.branches ?? []).length < 10 && <button className="btn-ghost btn-sm text-accent-2" onClick={() => set({ branches: [...data.branches, { id: uid('r'), weight: 50 }] })}><Plus size={13} /> Add branch</button>}
          <p className="text-[11px] text-muted">Give each branch its own message. To see which branch gets more clicks, replies and sales, save the flow and start a test on this step on the <Link className="underline" to="/ab-tests?split=1">A/B tests</Link> page.</p>
        </div>
      );
    case 'checkout':
      return <CheckoutForm data={data} set={set} />;
    case 'goto':
      return (
        <select className="input" value={data.flow_id} onChange={(e) => set({ flow_id: e.target.value })}>
          <option value="">Choose a flow…</option>
          {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
      );
    case 'webhook':
      return (
        <div className="space-y-3">
          <div><span className="label">URL</span><input className="input font-mono text-xs" value={data.url} onChange={(e) => set({ url: e.target.value })} /></div>
          <div><span className="label">Method</span><select className="input" value={data.method} onChange={(e) => set({ method: e.target.value })}><option>POST</option><option>GET</option></select></div>
          <div><span className="label">Save raw response to field (optional)</span><input className="input font-mono" value={data.save_to_field ?? ''} onChange={(e) => set({ save_to_field: e.target.value.replace(/[^\w]/g, '') || undefined })} /></div>
          <div>
            <span className="label">Headers (JSON)</span>
            <textarea
              className="input font-mono text-xs"
              rows={3}
              defaultValue={data.headers ? JSON.stringify(data.headers, null, 2) : ''}
              placeholder='{"Authorization": "Bearer …"}'
              onBlur={(e) => {
                try {
                  set({ headers: e.target.value.trim() ? JSON.parse(e.target.value) : undefined });
                } catch {
                  alert('Headers must be valid JSON');
                }
              }}
            />
          </div>
          <div className="text-[11px] text-muted space-y-1">
            <p>We POST the contact, their tags and fields, and their last answer. Your endpoint (n8n, Make, your AI agent) can answer with:</p>
            <pre className="bg-paper p-2 rounded font-mono whitespace-pre-wrap">{`{ "messages": ["Hi! ..."],\n  "set_fields": {"budget": "500"},\n  "add_tags": ["hot-lead"] }`}</pre>
            <p>Replies are sent right away, so you can plug in an AI model to answer DMs.</p>
          </div>
        </div>
      );
  }
}

function CheckoutForm({ data, set }: { data: any; set: (p: any) => void }) {
  const { data: products } = useQuery({ queryKey: ['products'], queryFn: () => api.get<any[]>('/products') });
  return (
    <div className="space-y-3">
      <div>
        <span className="label">Product</span>
        <select className="input" value={data.product_id ?? ''} onChange={(e) => set({ product_id: e.target.value })}>
          <option value="">Choose a product…</option>
          {(products ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}{p.price_text ? ` (${p.price_text})` : ''}{p.active ? '' : ' – off'}</option>)}
        </select>
        {products && !products.length && <p className="text-[11px] text-muted mt-1">Add a product on the <Link className="underline" to="/sales">Sales</Link> page first.</p>}
      </div>
      <div>
        <span className="label">Message (optional)</span>
        <textarea className="input" rows={3} maxLength={1000} placeholder="Here's your link for {{product_name}} ({{price}}) 👇" value={data.text ?? ''} onChange={(e) => set({ text: e.target.value })} />
      </div>
      <div>
        <span className="label">Button text</span>
        <input className="input" maxLength={20} value={data.button_title ?? ''} onChange={(e) => set({ button_title: e.target.value })} />
      </div>
      <p className="text-[11px] text-muted">Each person gets their own link, so igauto knows who paid. Put an "Ask a question" step that saves <code>email</code> before this step to prefill the checkout. When the payment comes in, the buyer is tagged and gets the download message from the product.</p>
    </div>
  );
}
