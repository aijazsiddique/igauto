import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Plus, Send, Trash2, RotateCcw, UserRound } from 'lucide-react';
import { api } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, Empty, Field, Loading, PageHeader, Spinner, TagInput, Toggle, useToast } from '../components/ui';

const BLANK = {
  name: 'AI assistant',
  account_id: null as string | null,
  active: false,
  provider_id: null as string | null,
  model: '',
  instructions: '',
  knowledge: '',
  handoff_keywords: ['human', 'agent', 'real person'],
  handoff_message: "Good question! I'm getting a teammate to answer you personally 🙏",
  handoff_tag: 'needs-human',
  pause_minutes: 720,
  max_replies_per_day: 20,
  reply_delay_seconds: 6,
  history_messages: 12,
  max_tokens: 800,
  temperature: null as number | null,
};
type AgentForm = typeof BLANK & { id?: string };

export function AiAssistantPage() {
  const { data: agents, isLoading } = useQuery({ queryKey: ['ai-agents'], queryFn: () => api.get<any[]>('/ai/agents') });
  const { data: prov } = useQuery({ queryKey: ['ai-providers'], queryFn: () => api.get<any>('/ai/providers') });
  const [selected, setSelected] = useState<string | 'new' | null>(null);
  useEffect(() => {
    if (selected === null && agents) setSelected(agents[0]?.id ?? 'new');
  }, [agents, selected]);
  if (isLoading || !agents || !prov) return <Loading />;
  const providers = prov.providers as any[];
  const current = selected === 'new' ? null : agents.find((a) => a.id === selected) ?? null;
  return (
    <div>
      <PageHeader
        title="AI assistant"
        subtitle="Answers DMs from your own FAQ and product notes, in your tone. It replies only to people who just wrote to you (inside Instagram's 24-hour window) and hands the chat to you when it is not sure."
        actions={<button className="btn-outline" onClick={() => setSelected('new')}><Plus size={15} /> New assistant</button>}
      />
      {!providers.length && (
        <div className="card p-4 mb-5 bg-amber-50 border-amber-200 text-sm">
          Add an AI provider first (OpenAI, OpenRouter, Claude or any compatible API) in <Link className="underline font-medium" to="/settings?tab=ai">Settings › AI providers</Link>.
        </div>
      )}
      <div className="card p-4 mb-5 text-sm text-muted space-y-1">
        <p><b className="text-ink">How it works:</b> keyword automations, buttons and flows always go first. The assistant answers the other text messages. While it is on, welcome and default-reply automations are skipped for that account.</p>
        <p>When it hands off, it sends your hand-off message, adds the tag, pauses automations for that person and shows the chat in your Inbox. A person can also ask for a human with the hand-off words.</p>
      </div>
      {agents.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-5">
          {agents.map((a) => (
            <button key={a.id} onClick={() => setSelected(a.id)} className={`card px-3 py-2 text-left text-sm ${selected === a.id ? 'ring-2 ring-accent' : ''}`}>
              <div className="font-medium flex items-center gap-2">
                <Bot size={14} /> {a.name}
                <Badge tone={a.active ? 'green' : 'gray'}>{a.active ? 'on' : 'off'}</Badge>
              </div>
              <div className="text-xs text-muted">{a.account_username ? `@${a.account_username}` : 'All accounts'} · {a.replies_7d} replies, {a.handoffs_7d} hand-offs (7 days)</div>
            </button>
          ))}
        </div>
      )}
      {selected === 'new' || current ? (
        <AgentEditor key={selected ?? 'x'} agent={current} providers={providers} onSaved={(id) => setSelected(id)} onDeleted={() => setSelected(null)} />
      ) : (
        <Empty icon={<Bot size={18} />} title="No assistant yet" />
      )}
    </div>
  );
}

function AgentEditor({ agent, providers, onSaved, onDeleted }: { agent: any | null; providers: any[]; onSaved: (id: string) => void; onDeleted: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { accounts } = useAccounts();
  const [f, setF] = useState<AgentForm>(() => (agent ? { ...BLANK, ...agent, temperature: agent.temperature === null ? null : Number(agent.temperature) } : { ...BLANK }));
  const set = (p: Partial<AgentForm>) => setF((x) => ({ ...x, ...p }));
  const providerId = f.provider_id ?? providers.find((p) => p.is_default)?.id ?? providers[0]?.id ?? null;
  const provider = providers.find((p) => p.id === providerId);
  const { data: models } = useQuery({
    queryKey: ['ai-models', providerId],
    queryFn: () => api.get<any>(`/ai/providers/${providerId}/models`),
    enabled: !!providerId,
    staleTime: 300_000,
  });
  const payload = () => ({
    name: f.name, account_id: f.account_id || null, active: f.active, provider_id: f.provider_id || null, model: f.model.trim(),
    instructions: f.instructions, knowledge: f.knowledge, handoff_keywords: f.handoff_keywords, handoff_message: f.handoff_message,
    handoff_tag: f.handoff_tag.trim() || 'needs-human', pause_minutes: Number(f.pause_minutes), max_replies_per_day: Number(f.max_replies_per_day),
    reply_delay_seconds: Number(f.reply_delay_seconds), history_messages: Number(f.history_messages), max_tokens: Number(f.max_tokens),
    temperature: f.temperature === null || (f.temperature as any) === '' ? null : Number(f.temperature),
  });
  const save = useMutation({
    mutationFn: () => (agent ? api.patch(`/ai/agents/${agent.id}`, payload()) : api.post('/ai/agents', payload())),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['ai-agents'] });
      toast.ok(r.active ? 'Saved. The assistant is on.' : 'Saved. The assistant is off until you turn it on.');
      onSaved(r.id);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const del = useMutation({
    mutationFn: () => api.del(`/ai/agents/${agent.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ai-agents'] });
      toast.ok('Assistant deleted');
      onDeleted();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const knowledgeLen = f.knowledge.length;
  return (
    <div className="grid lg:grid-cols-[1fr_380px] gap-5 items-start">
      <div className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <Toggle checked={f.active} onChange={(v) => set({ active: v })} label={f.active ? 'On: answers DMs' : 'Off'} />
          <div className="flex gap-2">
            {agent && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Delete this assistant?') && del.mutate()}><Trash2 size={14} /> Delete</button>}
            <button className="btn-accent" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? <Spinner /> : null} Save</button>
          </div>
        </div>
        <div className="grid sm:grid-cols-2 gap-x-4">
          <Field label="Name"><input className="input" value={f.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} /></Field>
          <Field label="Instagram account">
            <select className="input" value={f.account_id ?? ''} onChange={(e) => set({ account_id: e.target.value || null })}>
              <option value="">All accounts in this workspace</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
            </select>
          </Field>
          <Field label="AI provider" hint={<Link className="underline" to="/settings?tab=ai">Manage providers</Link>}>
            <select className="input" value={f.provider_id ?? ''} onChange={(e) => set({ provider_id: e.target.value || null, model: '' })}>
              <option value="">Default provider{providers.find((p) => p.is_default) ? ` (${providers.find((p) => p.is_default).name})` : ''}</option>
              {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
          <Field label="Model" hint={models?.error ? `Could not list models: ${models.error}` : `Empty = the provider's default${provider?.default_model ? ` (${provider.default_model})` : ''}`}>
            <input className="input font-mono text-xs" list="agent-models" value={f.model} onChange={(e) => set({ model: e.target.value })} placeholder={provider?.default_model || 'model name'} />
            <datalist id="agent-models">{(models?.models ?? []).map((m: any) => <option key={m.id} value={m.id}>{m.name ?? ''}</option>)}</datalist>
          </Field>
        </div>
        <Field label="Knowledge: FAQ, products, prices, links" hint={`${knowledgeLen.toLocaleString()} / 60,000 characters. The assistant only uses what is written here (and the chat). Links are given exactly as written.`}>
          <textarea className="input font-mono text-xs" rows={12} maxLength={60000} value={f.knowledge} onChange={(e) => set({ knowledge: e.target.value })}
            placeholder={'Products:\n- Couples Budget Planner (PDF), $9: https://...\n\nFAQ:\nQ: Is it a printable?\nA: Yes, A4 and US Letter.\n\nShipping: instant download, no physical item.'} />
        </Field>
        <Field label="Tone and rules" hint="For example: friendly, short, use one emoji, always offer the planner link when someone asks about budgeting.">
          <textarea className="input" rows={4} maxLength={8000} value={f.instructions} onChange={(e) => set({ instructions: e.target.value })} />
        </Field>
        <h3 className="font-semibold mt-2 mb-3 flex items-center gap-2"><UserRound size={16} /> Hand-off to you</h3>
        <Field label="Words that ask for a person" hint="If a message contains one of these, the assistant hands off right away without asking the AI.">
          <TagInput value={f.handoff_keywords} onChange={(v) => set({ handoff_keywords: v })} placeholder="human, agent…" />
        </Field>
        <div className="grid sm:grid-cols-2 gap-x-4">
          <Field label="Hand-off message (optional)"><textarea className="input" rows={2} maxLength={1000} value={f.handoff_message} onChange={(e) => set({ handoff_message: e.target.value })} /></Field>
          <div>
            <Field label="Tag the person with"><input className="input" maxLength={64} value={f.handoff_tag} onChange={(e) => set({ handoff_tag: e.target.value })} /></Field>
            <Field label="Pause automations for this person (hours)">
              <input className="input" type="number" min={0} max={720} value={Math.round(f.pause_minutes / 60)} onChange={(e) => set({ pause_minutes: Math.max(0, Number(e.target.value) || 0) * 60 })} />
            </Field>
          </div>
        </div>
        <details className="mt-1">
          <summary className="text-sm font-medium cursor-pointer">Advanced</summary>
          <div className="grid sm:grid-cols-3 gap-x-4 mt-3">
            <Field label="Wait before answering (s)" hint="Collects several quick messages into one answer"><input className="input" type="number" min={0} max={120} value={f.reply_delay_seconds} onChange={(e) => set({ reply_delay_seconds: Number(e.target.value) })} /></Field>
            <Field label="Max AI replies per person / day" hint="After this it hands off"><input className="input" type="number" min={1} max={500} value={f.max_replies_per_day} onChange={(e) => set({ max_replies_per_day: Number(e.target.value) })} /></Field>
            <Field label="Messages of history sent"><input className="input" type="number" min={1} max={40} value={f.history_messages} onChange={(e) => set({ history_messages: Number(e.target.value) })} /></Field>
            <Field label="Max tokens" hint="Raise it for reasoning models"><input className="input" type="number" min={64} max={8000} value={f.max_tokens} onChange={(e) => set({ max_tokens: Number(e.target.value) })} /></Field>
            <Field label="Temperature" hint="Empty = model default"><input className="input" type="number" min={0} max={2} step={0.1} value={f.temperature ?? ''} onChange={(e) => set({ temperature: e.target.value === '' ? null : Number(e.target.value) })} /></Field>
          </div>
        </details>
      </div>
      <TestChat agentId={agent?.id} overrides={payload()} disabled={!providers.length} />
    </div>
  );
}

function TestChat({ agentId, overrides, disabled }: { agentId?: string; overrides: any; disabled: boolean }) {
  const [msgs, setMsgs] = useState<{ role: 'user' | 'assistant'; text: string; note?: string }[]>([]);
  const [text, setText] = useState('');
  const toast = useToast();
  const history = useMemo(() => msgs.filter((m) => m.text).map((m) => ({ role: m.role, text: m.text })), [msgs]);
  const send = useMutation({
    mutationFn: (m: string) => api.post('/ai/agents/test', { agent_id: agentId, overrides, messages: [...history, { role: 'user', text: m }] }),
    onSuccess: (r: any) => {
      setMsgs((x) => [...x, { role: 'assistant', text: r.reply ?? '', note: r.handoff ? `Hands off to you${r.reason ? `: ${r.reason}` : ''}` : r.model ? `${r.model} · ${r.input_tokens + r.output_tokens} tokens` : undefined }]);
    },
    onError: (e: Error) => {
      toast.error(e.message);
      setMsgs((x) => x.slice(0, -1));
    },
  });
  const submit = () => {
    const m = text.trim();
    if (!m || send.isPending) return;
    setMsgs((x) => [...x, { role: 'user', text: m }]);
    setText('');
    send.mutate(m);
  };
  return (
    <div className="card p-4 lg:sticky lg:top-4">
      <div className="flex items-center justify-between mb-2">
        <div className="font-semibold text-sm">Try it</div>
        <button className="btn-ghost btn-sm" onClick={() => setMsgs([])} title="Start over"><RotateCcw size={14} /></button>
      </div>
      <p className="text-xs text-muted mb-3">Uses the settings on the left, even unsaved ones. Nothing is sent to Instagram.</p>
      <div className="bg-paper rounded-lg p-3 h-80 overflow-y-auto space-y-2 mb-3">
        {!msgs.length && <div className="text-xs text-muted">Write a message like a customer would, e.g. “how much is the planner?”</div>}
        {msgs.map((m, i) => (
          <div key={i} className={m.role === 'user' ? 'text-right' : ''}>
            {m.text && <div className={`inline-block max-w-[85%] text-sm px-3 py-2 rounded-2xl whitespace-pre-wrap text-left ${m.role === 'user' ? 'bg-accent text-white' : 'bg-white border border-line'}`}>{m.text}</div>}
            {m.note && <div className={`text-[11px] mt-0.5 ${m.note.startsWith('Hands off') ? 'text-warn font-medium' : 'text-muted'}`}>{m.note}</div>}
          </div>
        ))}
        {send.isPending && <div className="text-xs text-muted flex items-center gap-1"><Spinner /> thinking…</div>}
      </div>
      <div className="flex gap-2">
        <input className="input" value={text} disabled={disabled} placeholder="Customer message" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        <button className="btn-accent" disabled={disabled || send.isPending || !text.trim()} onClick={submit} aria-label="Send test message"><Send size={15} /></button>
      </div>
    </div>
  );
}
