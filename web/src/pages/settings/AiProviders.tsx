import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Pencil, Trash2, PlugZap, Star } from 'lucide-react';
import { api, timeAgo } from '../../lib/api';
import { Badge, Empty, Field, Loading, Modal, Spinner, Toggle, useToast } from '../../components/ui';

const KINDS: { id: string; label: string; hint: string }[] = [
  { id: 'openai', label: 'OpenAI', hint: 'Key from platform.openai.com › API keys' },
  { id: 'openrouter', label: 'OpenRouter', hint: 'One key for hundreds of models (openrouter.ai › Keys). Model names look like provider/model.' },
  { id: 'anthropic', label: 'Claude (Anthropic)', hint: 'Key from console.anthropic.com › API keys' },
  { id: 'openai_compatible', label: 'OpenAI-compatible API', hint: 'Groq, DeepSeek, Together, Mistral, a self-hosted Ollama or LM Studio… Base URL usually ends in /v1.' },
  { id: 'anthropic_compatible', label: 'Anthropic-compatible API', hint: 'Any server that speaks the Anthropic Messages API. Give its base URL.' },
];
const kindLabel = (k: string) => KINDS.find((x) => x.id === k)?.label ?? k;

export function AiProvidersTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['ai-providers'], queryFn: () => api.get<any>('/ai/providers') });
  const usage = useQuery({ queryKey: ['ai-usage'], queryFn: () => api.get<any[]>('/ai/usage?days=30') });
  const [edit, setEdit] = useState<any | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const test = useMutation({
    mutationFn: (id: string) => { setTesting(id); return api.post(`/ai/providers/${id}/test`, {}); },
    onSuccess: (r: any) => { (r.ok ? toast.ok : toast.error)(r.message); qc.invalidateQueries({ queryKey: ['ai-providers'] }); },
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => setTesting(null),
  });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/ai/providers/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['ai-providers'] }), onError: (e: Error) => toast.error(e.message) });
  const makeDefault = useMutation({ mutationFn: (id: string) => api.patch(`/ai/providers/${id}`, { is_default: true }), onSuccess: () => qc.invalidateQueries({ queryKey: ['ai-providers'] }), onError: (e: Error) => toast.error(e.message) });
  if (isLoading || !data) return <Loading />;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted max-w-2xl">Used by the AI assistant and Reel scripts. Keys are stored encrypted and never shown again. You pay the provider for what you use.</p>
        <button className="btn-accent" onClick={() => setEdit({})}><Plus size={15} /> Add provider</button>
      </div>
      {!data.providers.length ? (
        <Empty icon={<PlugZap size={18} />} title="No AI provider yet">Add OpenAI, OpenRouter, Claude or any OpenAI- or Anthropic-compatible API.</Empty>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {data.providers.map((p: any) => (
            <div key={p.id} className="card p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold flex items-center gap-2">{p.name}{p.is_default && <Badge tone="accent">default</Badge>}</div>
                  <div className="text-xs text-muted">{kindLabel(p.kind)} · <span className="font-mono break-all">{p.base_url}</span></div>
                  <div className="text-xs text-muted">Model: <span className="font-mono">{p.default_model || 'not set'}</span> · Key: {p.has_key ? <span className="font-mono">{p.key_hint}</span> : 'none'}</div>
                  {p.last_test_at && <div className={`text-xs mt-1 ${p.last_test_ok ? 'text-ok' : 'text-bad'}`}>{p.last_test_message} ({timeAgo(p.last_test_at)})</div>}
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-3">
                <button className="btn-outline btn-sm" disabled={!!testing} onClick={() => test.mutate(p.id)}>{testing === p.id ? <Spinner /> : <PlugZap size={13} />} Test</button>
                <button className="btn-outline btn-sm" onClick={() => setEdit(p)}><Pencil size={13} /> Edit</button>
                {!p.is_default && <button className="btn-ghost btn-sm" onClick={() => makeDefault.mutate(p.id)}><Star size={13} /> Make default</button>}
                <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete ${p.name}? Assistants and scripts using it switch to the default provider.`) && del.mutate(p.id)} aria-label="Delete provider"><Trash2 size={13} /></button>
              </div>
            </div>
          ))}
        </div>
      )}
      {(usage.data ?? []).length > 0 && (
        <div className="card overflow-x-auto">
          <div className="px-4 pt-4 font-semibold text-sm">Use in the last 30 days</div>
          <table className="w-full text-sm">
            <thead><tr><th className="th">For</th><th className="th">Provider</th><th className="th">Model</th><th className="th">Calls</th><th className="th">Failed</th><th className="th">Tokens in / out</th></tr></thead>
            <tbody>
              {usage.data!.map((u, n) => (
                <tr key={n}>
                  <td className="td">{({ dm_reply: 'DM replies', dm_test: 'Assistant tests', script: 'Reel scripts', test: 'Connection tests' } as any)[u.purpose] ?? u.purpose}</td>
                  <td className="td">{u.provider}</td>
                  <td className="td font-mono text-xs">{u.model}</td>
                  <td className="td">{u.calls}</td>
                  <td className="td">{u.failed}</td>
                  <td className="td text-xs">{u.input_tokens.toLocaleString()} / {u.output_tokens.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <ProviderEditor provider={edit} defaults={data.default_base_urls} onClose={() => setEdit(null)} />}
    </div>
  );
}

function ProviderEditor({ provider, defaults, onClose }: { provider: any; defaults: Record<string, string>; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const isNew = !provider.id;
  const [kind, setKind] = useState(provider.kind ?? 'openai');
  const [name, setName] = useState(provider.name ?? '');
  const [baseUrl, setBaseUrl] = useState(provider.base_url ?? '');
  const [key, setKey] = useState('');
  const [model, setModel] = useState(provider.default_model ?? '');
  const [isDefault, setIsDefault] = useState(!!provider.is_default);
  const compatible = kind.endsWith('_compatible');
  const models = useQuery({ queryKey: ['ai-models', provider.id], queryFn: () => api.get<any>(`/ai/providers/${provider.id}/models`), enabled: !isNew, staleTime: 300_000 });
  const save = useMutation({
    mutationFn: () => {
      const b: any = { name: name.trim() || kindLabel(kind), kind, default_model: model.trim(), is_default: isDefault || undefined };
      if (compatible || baseUrl.trim()) b.base_url = compatible ? baseUrl.trim() : baseUrl.trim() || undefined;
      if (key.trim()) b.api_key = key.trim();
      return isNew ? api.post('/ai/providers', b) : api.patch(`/ai/providers/${provider.id}`, b);
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ai-providers'] }); qc.invalidateQueries({ queryKey: ['ai-models'] }); toast.ok('Saved. Click Test to check it.'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const removeKey = useMutation({
    mutationFn: () => api.patch(`/ai/providers/${provider.id}`, { api_key: null }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ai-providers'] }); toast.ok('Key removed'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const k = KINDS.find((x) => x.id === kind)!;
  return (
    <Modal open onClose={onClose} title={isNew ? 'Add AI provider' : `Edit ${provider.name}`} footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={save.isPending} onClick={() => save.mutate()}>Save</button></>}>
      <Field label="Type" hint={k.hint}>
        <select className="input" value={kind} onChange={(e) => { setKind(e.target.value); if (!e.target.value.endsWith('_compatible')) setBaseUrl(''); }}>
          {KINDS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </select>
      </Field>
      <Field label="Name"><input className="input" maxLength={80} placeholder={k.label} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label={compatible ? 'Base URL' : 'Base URL (optional)'} hint={compatible ? 'e.g. https://api.groq.com/openai/v1 or https://api.deepseek.com/v1' : `Leave empty for ${defaults[kind]}`}>
        <input className="input font-mono text-xs" value={baseUrl} placeholder={defaults[kind] || 'https://…/v1'} onChange={(e) => setBaseUrl(e.target.value)} />
      </Field>
      <Field label="API key" hint={isNew ? (compatible ? 'Leave empty if your server needs no key' : undefined) : provider.has_key ? `Saved (${provider.key_hint}). Leave empty to keep it.` : 'No key saved'}>
        <input className="input font-mono text-xs" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
      </Field>
      {!isNew && provider.has_key && compatible && <button className="btn-ghost btn-sm text-bad -mt-2 mb-3" onClick={() => removeKey.mutate()}>Remove saved key</button>}
      <Field label="Default model" hint={isNew ? 'Save first to pick from the provider\'s model list, or type the model name.' : models.data?.error ? `Could not list models: ${models.data.error}` : 'Pick from the list or type a name.'}>
        <input className="input font-mono text-xs" list="prov-models" value={model} onChange={(e) => setModel(e.target.value)} placeholder="model name" />
        <datalist id="prov-models">{(models.data?.models ?? []).map((m: any) => <option key={m.id} value={m.id}>{m.name ?? ''}</option>)}</datalist>
      </Field>
      {provider.is_default ? <p className="text-xs text-muted">This is the default provider for this workspace.</p> : <Toggle checked={isDefault} onChange={setIsDefault} label="Default provider for this workspace" />}
    </Modal>
  );
}
