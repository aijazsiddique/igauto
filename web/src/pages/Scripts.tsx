import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clapperboard, Copy, ExternalLink, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, fmtDate, qs } from '../lib/api';
import { Badge, Empty, Field, Loading, Modal, PageHeader, Spinner, Tabs, useToast } from '../components/ui';
import { WriteScriptModal } from '../components/WriteScript';

const STATUS_TABS = [
  { id: '', label: 'All' },
  { id: 'ready', label: 'Ready' },
  { id: 'planned', label: 'Planned' },
  { id: 'posted', label: 'Posted' },
  { id: 'archived', label: 'Archived' },
];

const tone: Record<string, string> = { ready: 'green', planned: 'blue', posted: 'accent', archived: 'gray', generating: 'amber', failed: 'red' };

export function ScriptsPage() {
  const [status, setStatus] = useState('');
  const [pick, setPick] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: ['ideas', status],
    queryFn: () => api.get<any[]>(`/ideas${qs({ status })}`),
    refetchInterval: (q) => ((q.state.data as any[] | undefined)?.some((i) => i.status === 'generating') ? 3000 : false),
  });
  return (
    <div>
      <PageHeader
        title="Reel scripts"
        subtitle="Scripts written by AI from your competitors' outlier posts: hooks, a beat-by-beat Reel, caption and hashtags for your account."
        actions={<button className="btn-accent" onClick={() => setPick(true)}><Plus size={15} /> From outlier posts</button>}
      />
      <Tabs tabs={STATUS_TABS} value={status} onChange={setStatus} />
      {isLoading ? <Loading /> : !data?.length ? (
        <Empty icon={<Clapperboard size={18} />} title="No scripts yet">
          Open <Link className="underline" to="/competitors">Competitors</Link>, find an outlier post and click <b>Write Reel script</b>, or pick posts with the button above.
        </Empty>
      ) : (
        <div className="space-y-4">{data.map((i) => <IdeaCard key={i.id} idea={i} />)}</div>
      )}
      {pick && <PickPosts onClose={() => setPick(false)} />}
    </div>
  );
}

function scriptText(i: any) {
  const lines = [i.title, '', 'HOOKS', ...(i.hooks ?? []).map((h: string, n: number) => `${n + 1}. ${h}`), '', 'SCRIPT'];
  for (const b of i.script?.beats ?? []) {
    lines.push(`[${b.time}] ${b.visual}`);
    if (b.on_screen_text) lines.push(`  Text: ${b.on_screen_text}`);
    if (b.voiceover) lines.push(`  Voice: ${b.voiceover}`);
  }
  lines.push('', 'CAPTION', i.caption, '', (i.hashtags ?? []).map((h: string) => '#' + h).join(' '));
  if (i.cta) lines.push('', `CTA: ${i.cta}`);
  return lines.join('\n');
}

function IdeaCard({ idea: i }: { idea: any }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [edit, setEdit] = useState(false);
  const [redo, setRedo] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['ideas'] });
  const setStatus = useMutation({ mutationFn: (s: string) => api.patch(`/ideas/${i.id}`, { status: s }), onSuccess: refresh, onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: () => api.del(`/ideas/${i.id}`), onSuccess: () => { refresh(); toast.ok('Script deleted'); }, onError: (e: Error) => toast.error(e.message) });
  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-semibold">{i.status === 'generating' ? 'Writing…' : i.title || 'Reel idea'}</h3>
            <Badge tone={tone[i.status] ?? 'gray'}>{i.status}</Badge>
            {i.account_username && <span className="text-xs text-muted">for @{i.account_username}</span>}
          </div>
          <div className="text-xs text-muted mt-1">
            From @{i.source_username}{i.source_score ? ` · ${Number(i.source_score).toFixed(1)}x ${i.source_metric === 'views' ? 'views' : 'engagement'}` : ''}
            {i.source_permalink && <> · <a className="underline inline-flex items-center gap-0.5" href={i.source_permalink} target="_blank" rel="noreferrer">original post <ExternalLink size={11} /></a></>}
            {' · '}{fmtDate(i.created_at)}{i.model ? ` · ${i.model}` : ''}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {i.status !== 'generating' && i.status !== 'failed' && (
            <>
              <button className="btn-outline btn-sm" onClick={async () => { try { await navigator.clipboard.writeText(scriptText(i)); toast.ok('Copied'); } catch { toast.error('Could not copy'); } }}><Copy size={13} /> Copy</button>
              <button className="btn-outline btn-sm" onClick={() => setEdit(true)}><Pencil size={13} /> Edit</button>
              <select className="input w-auto py-1 text-sm" value={i.status} onChange={(e) => setStatus.mutate(e.target.value)} aria-label="Status">
                <option value="ready">Ready</option>
                <option value="planned">Planned</option>
                <option value="posted">Posted</option>
                <option value="archived">Archived</option>
              </select>
            </>
          )}
          {i.status !== 'generating' && <button className="btn-outline btn-sm" onClick={() => setRedo(true)}><RefreshCw size={13} /> Rewrite</button>}
          <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Delete this script?') && del.mutate()} aria-label="Delete script"><Trash2 size={13} /></button>
        </div>
      </div>
      {i.status === 'generating' && <div className="text-sm text-muted mt-3 flex items-center gap-2"><Spinner /> The AI is writing this script. It usually takes under a minute.</div>}
      {i.status === 'failed' && <div className="text-sm text-bad mt-3">{i.error}</div>}
      {i.why_it_worked && <p className="text-sm text-muted mt-3"><b className="text-ink">Why it worked:</b> {i.why_it_worked}</p>}
      {i.hooks?.length > 0 && (
        <div className="mt-3">
          <div className="label">Hooks</div>
          <ol className="list-decimal pl-5 text-sm space-y-0.5">{i.hooks.map((h: string, n: number) => <li key={n}>{h}</li>)}</ol>
        </div>
      )}
      {i.script?.beats?.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <div className="label">Script{i.script.length_seconds ? ` (about ${i.script.length_seconds}s)` : ''}</div>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-muted"><th className="py-1 pr-3">Time</th><th className="py-1 pr-3">On screen</th><th className="py-1 pr-3">Text overlay</th><th className="py-1">Voice</th></tr></thead>
            <tbody>
              {i.script.beats.map((b: any, n: number) => (
                <tr key={n} className="border-t border-line align-top"><td className="py-1.5 pr-3 whitespace-nowrap text-muted">{b.time}</td><td className="py-1.5 pr-3">{b.visual}</td><td className="py-1.5 pr-3 font-medium">{b.on_screen_text}</td><td className="py-1.5">{b.voiceover}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {i.caption && (
        <div className="mt-3">
          <div className="label">Caption</div>
          <p className="text-sm whitespace-pre-wrap">{i.caption}</p>
          {i.hashtags?.length > 0 && <p className="text-sm text-blue-700 mt-1">{i.hashtags.map((h: string) => '#' + h).join(' ')}</p>}
          {i.cta && <p className="text-xs text-muted mt-1">Call to action: {i.cta}</p>}
        </div>
      )}
      {edit && <EditIdea idea={i} onClose={() => setEdit(false)} />}
      {redo && <Rewrite idea={i} onClose={() => setRedo(false)} />}
    </div>
  );
}

function EditIdea({ idea, onClose }: { idea: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState(idea.title ?? '');
  const [hooks, setHooks] = useState((idea.hooks ?? []).join('\n'));
  const [beats, setBeats] = useState<any[]>(idea.script?.beats ?? []);
  const [caption, setCaption] = useState(idea.caption ?? '');
  const [tags, setTags] = useState((idea.hashtags ?? []).map((h: string) => '#' + h).join(' '));
  const [cta, setCta] = useState(idea.cta ?? '');
  const save = useMutation({
    mutationFn: () => api.patch(`/ideas/${idea.id}`, {
      title, hooks: hooks.split('\n').map((h: string) => h.trim()).filter(Boolean).slice(0, 10),
      script: { length_seconds: idea.script?.length_seconds ?? undefined, beats: beats.filter((b) => b.time || b.visual || b.on_screen_text || b.voiceover) },
      caption, hashtags: tags.split(/[\s,]+/).filter(Boolean), cta,
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ideas'] }); toast.ok('Saved'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const setBeat = (n: number, p: any) => setBeats((b) => b.map((x, k) => (k === n ? { ...x, ...p } : x)));
  return (
    <Modal open onClose={onClose} title="Edit script" wide footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={save.isPending} onClick={() => save.mutate()}>Save</button></>}>
      <Field label="Title"><input className="input" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="Hooks (one per line)"><textarea className="input" rows={5} value={hooks} onChange={(e) => setHooks(e.target.value)} /></Field>
      <div className="label">Beats</div>
      <div className="space-y-2 mb-4">
        {beats.map((b, n) => (
          <div key={n} className="grid grid-cols-[80px_1fr_1fr_1fr_auto] gap-1.5">
            <input className="input text-xs" placeholder="0-3s" value={b.time} onChange={(e) => setBeat(n, { time: e.target.value })} />
            <input className="input text-xs" placeholder="On screen" value={b.visual} onChange={(e) => setBeat(n, { visual: e.target.value })} />
            <input className="input text-xs" placeholder="Text overlay" value={b.on_screen_text} onChange={(e) => setBeat(n, { on_screen_text: e.target.value })} />
            <input className="input text-xs" placeholder="Voice" value={b.voiceover} onChange={(e) => setBeat(n, { voiceover: e.target.value })} />
            <button className="btn-ghost btn-sm text-bad" onClick={() => setBeats((x) => x.filter((_, k) => k !== n))} aria-label="Remove beat"><Trash2 size={13} /></button>
          </div>
        ))}
        {beats.length < 30 && <button className="btn-ghost btn-sm text-accent-2" onClick={() => setBeats((x) => [...x, { time: '', visual: '', on_screen_text: '', voiceover: '' }])}><Plus size={13} /> Add beat</button>}
      </div>
      <Field label="Caption"><textarea className="input" rows={4} maxLength={2200} value={caption} onChange={(e) => setCaption(e.target.value)} /></Field>
      <Field label="Hashtags"><input className="input" value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
      <Field label="Call to action"><input className="input" maxLength={300} value={cta} onChange={(e) => setCta(e.target.value)} /></Field>
    </Modal>
  );
}

function Rewrite({ idea, onClose }: { idea: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [notes, setNotes] = useState(idea.user_notes ?? '');
  const go = useMutation({
    mutationFn: () => api.post(`/ideas/${idea.id}/regenerate`, { notes }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ideas'] }); toast.ok('Rewriting…'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title="Rewrite this script" footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={go.isPending} onClick={() => go.mutate()}>Rewrite</button></>}>
      <p className="text-sm text-muted mb-3">The current text is replaced with a new version.</p>
      <Field label="Notes for the AI"><textarea className="input" rows={4} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. shorter, more humour, end with 'comment PLAN'" /></Field>
    </Modal>
  );
}

function PickPosts({ onClose }: { onClose: () => void }) {
  const [sel, setSel] = useState<string[]>([]);
  const [write, setWrite] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ['competitor-posts', 'all-outliers'], queryFn: () => api.get<any[]>('/competitors/posts?outliers=true&sort=score&limit=60') });
  if (write) return <WriteScriptModal open postIds={sel} onClose={onClose} />;
  return (
    <Modal open onClose={onClose} title="Pick outlier posts (up to 10)" wide footer={<><button className="btn-ghost" onClick={onClose}>Cancel</button><button className="btn-accent" disabled={!sel.length} onClick={() => setWrite(true)}>Next ({sel.length})</button></>}>
      {isLoading ? <Loading /> : !data?.length ? (
        <p className="text-sm text-muted">No outlier posts yet. Track a niche on the <Link className="underline" to="/competitors">Competitors</Link> page first.</p>
      ) : (
        <div className="space-y-1.5 max-h-[60vh] overflow-y-auto">
          {data.map((p) => (
            <label key={p.id} className="flex items-start gap-2 p-2 rounded-lg hover:bg-paper cursor-pointer">
              <input type="checkbox" className="mt-1" checked={sel.includes(p.id)} disabled={!sel.includes(p.id) && sel.length >= 10}
                onChange={(e) => setSel((x) => (e.target.checked ? [...x, p.id] : x.filter((y) => y !== p.id)))} />
              <div className="text-sm min-w-0">
                <div><b>@{p.username}</b> · {Number(p.outlier_score).toFixed(1)}x {p.metric === 'views' ? 'views' : 'engagement'} · <span className="text-muted">{p.niche}</span></div>
                <div className="text-muted line-clamp-2">{p.caption || 'No caption'}</div>
              </div>
            </label>
          ))}
        </div>
      )}
    </Modal>
  );
}
