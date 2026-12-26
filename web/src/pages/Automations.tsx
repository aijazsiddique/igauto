import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Zap, Trash2, Pencil, MessageSquare, AtSign, Image as ImageIcon, Reply, Hand, HelpCircle, Link2, Radio, Inbox, Sparkles, Copy, FlaskConical } from 'lucide-react';
import { api, qs, timeAgo, TRIGGER_LABELS, uid } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, CopyField, Empty, Field, Loading, Modal, PageHeader, TagInput, Toggle, useToast } from '../components/ui';
import { MessageEditor, MessageData, cleanMessage, messagePreview } from '../components/MessageEditor';

const TRIGGERS = [
  { id: 'comment', icon: MessageSquare, desc: 'Someone comments a keyword on a post or reel. Reply publicly and send them a DM.' },
  { id: 'dm_keyword', icon: Inbox, desc: 'Someone sends you a DM containing a keyword.' },
  { id: 'story_reply', icon: Reply, desc: 'Someone replies to your story (optionally with a keyword).' },
  { id: 'story_mention', icon: AtSign, desc: 'Someone mentions you in their story.' },
  { id: 'welcome', icon: Hand, desc: 'Someone messages you for the first time.' },
  { id: 'default_reply', icon: Sparkles, desc: 'Any message no other automation handled.' },
  { id: 'ref_url', icon: Link2, desc: 'Someone opens your ig.me link with a ref code (for bio links, ads, QR codes).' },
  { id: 'ice_breaker', icon: HelpCircle, desc: 'A conversation starter question shown to new chats (max 4).' },
  { id: 'live_comment', icon: Radio, desc: 'Someone comments a keyword during your live.' },
];

interface Draft {
  id?: string;
  ab_test?: { id: string; status: string } | null;
  name: string;
  trigger_type: string;
  account_id: string | null;
  active: boolean;
  priority: number;
  flow_id: string | null;
  config: any;
  mode: 'flow' | 'message' | 'quick';
  message: MessageData;
  quick: { opening: string; button: string; linkText: string; linkTitle: string; linkUrl: string; followGate: boolean };
}

function emptyDraft(accountId: string): Draft {
  return {
    name: '',
    trigger_type: 'comment',
    account_id: accountId || null,
    active: true,
    priority: 0,
    flow_id: null,
    config: { keywords: [], match: 'contains', media_mode: 'any', public_reply_enabled: true, public_replies: ['Sent you a DM 📩', 'Check your DMs {{first_name}} ✨', 'Just sent it over 💌'] },
    mode: 'quick',
    message: { text: '' },
    quick: {
      opening: 'Hey {{first_name}}! Thanks for the comment. Tap below and I will send it right over 👇',
      button: 'Send me the link',
      linkText: 'Here you go 🎉',
      linkTitle: 'Open link',
      linkUrl: '',
      followGate: false,
    },
  };
}

/** Build the comment-to-DM flow graph used by the quick setup */
export function quickFlowGraph(q: Draft['quick']) {
  const nodes: any[] = [
    { id: 'start', type: 'start', position: { x: 0, y: 160 }, data: {} },
    { id: 'open', type: 'message', position: { x: 260, y: 120 }, data: { text: q.opening, buttons: [{ id: 'b1', title: q.button, type: 'postback' }] } },
    { id: 'link', type: 'message', position: { x: 900, y: 60 }, data: { text: q.linkText, buttons: [{ id: 'l1', title: q.linkTitle || 'Open link', type: 'url', url: q.linkUrl }] } },
  ];
  const edges: any[] = [{ source: 'start', sourceHandle: 'next', target: 'open' }];
  if (q.followGate) {
    nodes.push(
      { id: 'gate', type: 'condition', position: { x: 600, y: 140 }, data: { match: 'all', rules: [{ field: 'is_follower', op: 'is_true' }] } },
      { id: 'askfollow', type: 'message', position: { x: 900, y: 300 }, data: { text: 'Almost there! Follow us first, then tap the button again 🙏', buttons: [{ id: 'b2', title: 'I followed', type: 'postback' }] } },
    );
    edges.push(
      { source: 'open', sourceHandle: 'btn:b1', target: 'gate' },
      { source: 'gate', sourceHandle: 'true', target: 'link' },
      { source: 'gate', sourceHandle: 'false', target: 'askfollow' },
      { source: 'askfollow', sourceHandle: 'btn:b2', target: 'gate' },
    );
  } else {
    edges.push({ source: 'open', sourceHandle: 'btn:b1', target: 'link' });
  }
  return { nodes, edges };
}

function triggerSummary(a: any) {
  const c = a.config ?? {};
  const kw = (c.keywords ?? []).length ? `“${c.keywords.join('”, “')}”` : 'any text';
  switch (a.trigger_type) {
    case 'comment':
    case 'live_comment':
      return `${c.match === 'any' ? 'Any comment' : `Comment with ${kw}`} on ${c.media_mode === 'specific' ? `${(c.media_ids ?? []).length} selected post(s)` : 'any post'}`;
    case 'dm_keyword':
      return c.match === 'any' ? 'Any DM' : `DM ${c.match === 'exact' ? 'exactly' : 'containing'} ${kw}`;
    case 'story_reply':
      return (c.keywords ?? []).length ? `Story reply with ${kw}` : 'Any story reply';
    case 'ref_url':
      return `ig.me link with ref=${c.ref}`;
    case 'ice_breaker':
      return `Question: “${c.question}”`;
    default:
      return TRIGGER_LABELS[a.trigger_type];
  }
}

export function AutomationsPage() {
  const { accountId, accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const nav = useNavigate();
  const { data, isLoading } = useQuery({ queryKey: ['automations', accountId], queryFn: () => api.get<any[]>(`/automations${qs({ account_id: accountId })}`) });
  const toggle = useMutation({
    mutationFn: (a: any) => api.patch(`/automations/${a.id}`, { active: !a.active }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['automations'] }),
    onError: (e: Error) => toast.error(e.message),
  });
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/automations/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['automations'] });
      toast.ok('Automation deleted');
    },
  });
  const edit = (a: any) =>
    setDraft({
      ...emptyDraft(accountId),
      id: a.id,
      ab_test: a.ab_test ?? null,
      name: a.name,
      trigger_type: a.trigger_type,
      account_id: a.account_id,
      active: a.active,
      priority: a.priority,
      flow_id: a.flow_id,
      config: { ...a.config },
      mode: a.flow_id ? 'flow' : 'message',
      message: a.config?.message ?? { text: '' },
    });
  const duplicate = useMutation({
    mutationFn: (a: any) => api.post('/automations', { name: `${a.name} (copy)`, trigger_type: a.trigger_type, account_id: a.account_id, flow_id: a.flow_id, config: a.config, active: false, priority: a.priority }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['automations'] }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div>
      <PageHeader
        title="Automations"
        subtitle="Triggers that start a reply or a flow when people comment, DM, reply to or mention your stories."
        actions={<button className="btn-accent" onClick={() => setDraft(emptyDraft(accountId))} disabled={!accounts.length}><Plus size={15} /> New automation</button>}
      />
      {!accounts.length && <div className="card p-4 mb-4 text-sm">Connect an Instagram account on the <Link to="/accounts" className="underline">Accounts</Link> page first.</div>}
      {isLoading ? <Loading /> : !data?.length ? (
        <Empty icon={<Zap size={18} />} title="No automations yet">
          The classic one: someone comments “LINK” on your reel, you reply publicly and DM them the link. Click New automation to set it up in a minute.
        </Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Automation</th><th className="th">Trigger</th><th className="th">Response</th><th className="th text-right">Runs</th><th className="th" /></tr></thead>
            <tbody>
              {data.map((a) => {
                const T = TRIGGERS.find((t) => t.id === a.trigger_type);
                return (
                  <tr key={a.id} className="hover:bg-paper/60">
                    <td className="td">
                      <div className="flex items-center gap-3">
                        <Toggle checked={a.active} onChange={() => toggle.mutate(a)} />
                        <div>
                          <button className="font-medium hover:underline text-left" onClick={() => edit(a)}>{a.name}</button>
                          <div className="text-xs text-muted">{a.account_id ? `@${accounts.find((x) => x.id === a.account_id)?.username ?? '?'}` : 'All accounts'}</div>
                        </div>
                      </div>
                    </td>
                    <td className="td">
                      <div className="flex items-center gap-1.5 text-xs font-medium">{T && <T.icon size={13} />} {TRIGGER_LABELS[a.trigger_type]}</div>
                      <div className="text-xs text-muted max-w-xs truncate">{triggerSummary(a)}</div>
                    </td>
                    <td className="td text-xs">
                      {a.ab_test && <div className="mb-1"><Link to={`/ab-tests/${a.ab_test.id}`} className="chip bg-accent-soft text-accent-2"><FlaskConical size={11} /> A/B test {a.ab_test.status === 'paused' ? 'paused' : 'running'}</Link></div>}
                      {a.flow_id ? <Link to={`/flows/${a.flow_id}`} className="underline">Flow: {a.flow_name}</Link> : <span className="text-muted truncate block max-w-xs">{messagePreview(a.config?.message) || (a.config?.public_reply_enabled ? 'Public reply only' : '—')}</span>}
                    </td>
                    <td className="td text-right">
                      <div className="tabular-nums font-medium">{a.triggered_count}</div>
                      <div className="text-[11px] text-muted">{a.last_triggered_at ? timeAgo(a.last_triggered_at) : 'never'}</div>
                    </td>
                    <td className="td text-right whitespace-nowrap">
                      <button className="btn-ghost btn-sm" onClick={() => edit(a)} aria-label="Edit"><Pencil size={14} /></button>
                      {!a.ab_test && <button className="btn-ghost btn-sm" onClick={() => nav(`/ab-tests?new=${a.id}`)} aria-label="Start an A/B test" title="Start an A/B test"><FlaskConical size={14} /></button>}
                      <button className="btn-ghost btn-sm" onClick={() => duplicate.mutate(a)} aria-label="Duplicate"><Copy size={14} /></button>
                      <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete “${a.name}”?`) && del.mutate(a.id)} aria-label="Delete"><Trash2 size={14} /></button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {draft && <AutomationEditor draft={draft} onClose={() => setDraft(null)} />}
    </div>
  );
}

function PostPicker({ accountId, value, onChange }: { accountId: string | null; value: string[]; onChange: (v: string[]) => void }) {
  const { accounts } = useAccounts();
  const acc = accountId ?? accounts[0]?.id;
  const media = useQuery({ queryKey: ['ig-media', acc], queryFn: () => api.get(`/accounts/${acc}/media?limit=24`), enabled: !!acc, retry: false });
  if (!acc) return null;
  if (media.isLoading) return <Loading />;
  if (media.error) return <p className="text-xs text-bad">Could not load posts: {(media.error as Error).message}</p>;
  return (
    <div className="grid grid-cols-4 sm:grid-cols-6 gap-2 max-h-64 overflow-y-auto">
      {(media.data?.data ?? []).map((m: any) => {
        const on = value.includes(m.id);
        return (
          <button
            type="button"
            key={m.id}
            onClick={() => onChange(on ? value.filter((x) => x !== m.id) : [...value, m.id])}
            className={`relative aspect-square rounded-lg overflow-hidden border-2 ${on ? 'border-accent' : 'border-transparent'}`}
            title={m.caption ?? ''}
          >
            {m.thumbnail_url || m.media_url ? <img src={m.thumbnail_url ?? m.media_url} alt="" className="w-full h-full object-cover" /> : <div className="w-full h-full bg-line flex items-center justify-center"><ImageIcon size={16} /></div>}
            {on && <span className="absolute top-1 right-1 w-5 h-5 rounded-full bg-accent text-white text-[11px] flex items-center justify-center">✓</span>}
          </button>
        );
      })}
    </div>
  );
}

function AutomationEditor({ draft: initial, onClose }: { draft: Draft; onClose: () => void }) {
  const [d, setD] = useState<Draft>(initial);
  const { accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const flows = useQuery({ queryKey: ['flows'], queryFn: () => api.get<any[]>('/flows') });
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<any[]>('/tags') });
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const cfg = (p: any) => setD((x) => ({ ...x, config: { ...x.config, ...p } }));
  const isNew = !d.id;
  const t = d.trigger_type;
  const hasKeywords = ['comment', 'live_comment', 'dm_keyword', 'story_reply'].includes(t);
  const acc = accounts.find((a) => a.id === d.account_id) ?? accounts[0];

  useEffect(() => {
    if (d.mode === 'quick' && t !== 'comment' && t !== 'live_comment') set({ mode: 'message' });
  }, [t]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: async () => {
      let flowId = d.flow_id;
      const config: any = { ...d.config };
      delete config.message;
      if (d.mode === 'quick') {
        if (!d.quick.linkUrl.trim()) throw new Error('Add the link to send');
        const f = await api.post('/flows', { name: `${d.name || 'Comment'} → DM link`, account_id: d.account_id, graph: quickFlowGraph(d.quick) });
        flowId = f.id;
      } else if (d.mode === 'message') {
        flowId = null;
        const m = cleanMessage(d.message);
        if (Object.keys(m).length) config.message = m;
      }
      if (!['comment', 'live_comment', 'dm_keyword', 'story_reply'].includes(t)) {
        delete config.keywords;
        delete config.match;
      }
      if (!['comment', 'live_comment'].includes(t)) {
        delete config.media_mode; delete config.media_ids; delete config.public_reply_enabled; delete config.public_replies; delete config.dm_enabled; delete config.exclude_replies;
      }
      if (t !== 'ref_url') delete config.ref;
      if (t !== 'ice_breaker') delete config.question;
      if (config.media_mode !== 'specific') delete config.media_ids;
      if (Array.isArray(config.add_tags) && !config.add_tags.length) delete config.add_tags;
      if (config.cooldown_minutes === '' || config.cooldown_minutes == null || Number.isNaN(config.cooldown_minutes)) delete config.cooldown_minutes;
      const body = { name: d.name || TRIGGER_LABELS[t], trigger_type: t, account_id: d.account_id, active: d.active, priority: d.priority, flow_id: flowId, config };
      return { res: d.id ? await api.patch(`/automations/${d.id}`, body) : await api.post('/automations', body), quickFlow: d.mode === 'quick' ? flowId : null };
    },
    onSuccess: ({ quickFlow }) => {
      qc.invalidateQueries({ queryKey: ['automations'] });
      qc.invalidateQueries({ queryKey: ['flows'] });
      toast.ok(quickFlow ? 'Automation and flow created. You can fine-tune the flow on the canvas.' : 'Automation saved');
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={isNew ? 'New automation' : 'Edit automation'}
      footer={<>
        <button className="btn-outline" onClick={onClose}>Cancel</button>
        <button className="btn-accent" onClick={() => save.mutate()} disabled={save.isPending}>{isNew ? 'Create' : 'Save'}</button>
      </>}
    >
      {d.ab_test && (
        <div className="card p-3 mb-4 bg-accent-soft/50 border-accent/30 text-sm flex items-center gap-2">
          <FlaskConical size={15} className="shrink-0" />
          <span>This automation has an <Link className="underline" to={`/ab-tests/${d.ab_test.id}`}>A/B test</Link> {d.ab_test.status === 'paused' ? 'paused' : 'running'}. What you set here is version A; the other versions are set in the test.</span>
        </div>
      )}
      {isNew && (
        <div className="mb-5">
          <div className="label">When this happens</div>
          <div className="grid sm:grid-cols-3 gap-2">
            {TRIGGERS.map((tr) => (
              <button
                key={tr.id}
                type="button"
                onClick={() => set({ trigger_type: tr.id })}
                className={`text-left rounded-lg border p-3 transition ${t === tr.id ? 'border-accent bg-accent-soft' : 'border-line hover:border-ink/30'}`}
              >
                <div className="flex items-center gap-1.5 text-sm font-medium"><tr.icon size={14} /> {TRIGGER_LABELS[tr.id]}</div>
                <div className="text-[11px] text-muted mt-1 leading-snug">{tr.desc}</div>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-x-4">
        <Field label="Name"><input className="input" value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder={TRIGGER_LABELS[t]} /></Field>
        <Field label="Instagram account">
          <select className="input" value={d.account_id ?? ''} onChange={(e) => set({ account_id: e.target.value || null })}>
            <option value="">All accounts</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        </Field>
      </div>

      {hasKeywords && (
        <div className="grid sm:grid-cols-[1fr_180px] gap-x-4">
          <Field label="Keywords" hint="Press Enter after each. Matching ignores upper/lower case.">
            <TagInput value={d.config.keywords ?? []} onChange={(v) => cfg({ keywords: v })} placeholder={t === 'story_reply' ? 'Leave empty for any reply' : 'LINK, guide, price'} />
          </Field>
          <Field label="Match">
            <select className="input" value={d.config.match ?? 'contains'} onChange={(e) => cfg({ match: e.target.value })}>
              <option value="contains">Contains the word</option>
              <option value="exact">Exact message</option>
              <option value="starts_with">Starts with</option>
              <option value="any">Any text</option>
            </select>
          </Field>
        </div>
      )}

      {(t === 'comment' || t === 'live_comment') && (
        <>
          {t === 'comment' && (
            <Field label="Which posts">
              <div className="flex gap-4 mb-2 text-sm">
                <label className="flex items-center gap-1.5"><input type="radio" checked={d.config.media_mode !== 'specific'} onChange={() => cfg({ media_mode: 'any' })} /> Any post or reel</label>
                <label className="flex items-center gap-1.5"><input type="radio" checked={d.config.media_mode === 'specific'} onChange={() => cfg({ media_mode: 'specific' })} /> Specific posts</label>
              </div>
              {d.config.media_mode === 'specific' && <PostPicker accountId={d.account_id ?? acc?.id ?? null} value={d.config.media_ids ?? []} onChange={(v) => cfg({ media_ids: v })} />}
            </Field>
          )}
          <div className="border border-line rounded-lg p-3 mb-4">
            <Toggle checked={!!d.config.public_reply_enabled} onChange={(v) => cfg({ public_reply_enabled: v })} label="Reply to the comment publicly" />
            {d.config.public_reply_enabled && (
              <div className="mt-3 space-y-2">
                <div className="text-xs text-muted">One is picked at random each time, so replies don't look automated.</div>
                {(d.config.public_replies ?? []).map((r: string, i: number) => (
                  <div key={i} className="flex gap-2">
                    <input className="input" value={r} onChange={(e) => cfg({ public_replies: d.config.public_replies.map((x: string, j: number) => (j === i ? e.target.value : x)) })} />
                    <button type="button" className="btn-ghost btn-sm" onClick={() => cfg({ public_replies: d.config.public_replies.filter((_: string, j: number) => j !== i) })} aria-label="Remove reply"><Trash2 size={13} /></button>
                  </div>
                ))}
                <button type="button" className="btn-ghost btn-sm text-accent-2" onClick={() => cfg({ public_replies: [...(d.config.public_replies ?? []), ''] })}><Plus size={13} /> Add variation</button>
              </div>
            )}
          </div>
          <div className="mb-4 flex flex-wrap gap-4 text-sm">
            <Toggle checked={d.config.dm_enabled !== false} onChange={(v) => cfg({ dm_enabled: v })} label="Send a DM (private reply)" />
            <Toggle checked={!!d.config.exclude_replies} onChange={(v) => cfg({ exclude_replies: v })} label="Ignore replies to other comments" />
          </div>
        </>
      )}

      {t === 'ref_url' && (
        <Field label="Ref code" hint={acc && d.config.ref ? <span>Share this link: <CopyField value={`https://ig.me/m/${acc.username}?ref=${d.config.ref}`} /></span> : 'Letters, numbers, dashes'}>
          <input className="input" value={d.config.ref ?? ''} onChange={(e) => cfg({ ref: e.target.value.replace(/[^\w-]/g, '') })} placeholder="bio" />
        </Field>
      )}
      {t === 'ice_breaker' && (
        <Field label="Question shown in new chats" hint="Instagram shows up to 4 ice breakers per account.">
          <input className="input" maxLength={80} value={d.config.question ?? ''} onChange={(e) => cfg({ question: e.target.value })} placeholder="How much does it cost?" />
        </Field>
      )}

      {d.config.dm_enabled !== false && (
        <div className="mt-2">
          <div className="label">Then reply with</div>
          <div className="flex gap-2 mb-3 flex-wrap">
            {(t === 'comment' || t === 'live_comment') && (
              <button type="button" className={d.mode === 'quick' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => set({ mode: 'quick' })}>Link with tap-to-open (recommended)</button>
            )}
            <button type="button" className={d.mode === 'message' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => set({ mode: 'message' })}>A message</button>
            <button type="button" className={d.mode === 'flow' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'} onClick={() => set({ mode: 'flow' })}>A flow</button>
          </div>
          {d.mode === 'quick' && (
            <div className="border border-line rounded-lg p-4 bg-paper/40">
              <p className="text-xs text-muted mb-3">Instagram allows one private reply per comment. This sends a message with a button; when they tap it, the chat opens and the link is sent. Tapping also lets you message them for 24 hours.</p>
              <Field label="Opening message"><textarea className="input" rows={2} value={d.quick.opening} onChange={(e) => set({ quick: { ...d.quick, opening: e.target.value } })} /></Field>
              <div className="grid sm:grid-cols-2 gap-x-4">
                <Field label="Button title"><input className="input" maxLength={20} value={d.quick.button} onChange={(e) => set({ quick: { ...d.quick, button: e.target.value } })} /></Field>
                <Field label="Link to send"><input className="input" placeholder="https://…" value={d.quick.linkUrl} onChange={(e) => set({ quick: { ...d.quick, linkUrl: e.target.value } })} /></Field>
                <Field label="Message with the link"><input className="input" value={d.quick.linkText} onChange={(e) => set({ quick: { ...d.quick, linkText: e.target.value } })} /></Field>
                <Field label="Link button title"><input className="input" maxLength={20} value={d.quick.linkTitle} onChange={(e) => set({ quick: { ...d.quick, linkTitle: e.target.value } })} /></Field>
              </div>
              <Toggle checked={d.quick.followGate} onChange={(v) => set({ quick: { ...d.quick, followGate: v } })} label="Only send the link to followers (ask others to follow first)" />
            </div>
          )}
          {d.mode === 'message' && <div className="border border-line rounded-lg p-4"><MessageEditor value={d.message} onChange={(m) => set({ message: m })} /></div>}
          {d.mode === 'flow' && (
            <div className="flex gap-2">
              <select className="input" value={d.flow_id ?? ''} onChange={(e) => set({ flow_id: e.target.value || null })}>
                <option value="">Choose a flow…</option>
                {(flows.data ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
              <button
                type="button"
                className="btn-outline"
                onClick={async () => {
                  const f = await api.post('/flows', { name: d.name || 'New flow', account_id: d.account_id });
                  qc.invalidateQueries({ queryKey: ['flows'] });
                  toast.ok('Flow created. Save this automation, then build the flow.');
                  set({ flow_id: f.id });
                }}
              >
                New flow
              </button>
              {d.flow_id && <button type="button" className="btn-ghost" onClick={() => nav(`/flows/${d.flow_id}`)}>Open</button>}
            </div>
          )}
        </div>
      )}

      <details className="mt-5">
        <summary className="cursor-pointer text-sm font-medium">More options</summary>
        <div className="grid sm:grid-cols-3 gap-x-4 mt-3">
          <Field label="Add tags to the contact"><TagInput value={d.config.add_tags ?? []} onChange={(v) => cfg({ add_tags: v })} suggestions={(tags.data ?? []).map((x) => x.name)} placeholder="lead" /></Field>
          <Field label="Cooldown per person (minutes)" hint={t === 'default_reply' ? 'Default 1440 (once a day)' : '0 = no limit'}>
            <input className="input" type="number" min={0} value={d.config.cooldown_minutes ?? ''} onChange={(e) => cfg({ cooldown_minutes: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </Field>
          <Field label="Priority" hint="Higher runs first when several match"><input className="input" type="number" value={d.priority} onChange={(e) => set({ priority: Number(e.target.value) })} /></Field>
        </div>
        <div className="flex gap-4">
          <Toggle checked={!!d.config.once_per_contact} onChange={(v) => cfg({ once_per_contact: v })} label="Only once per person" />
          <Toggle checked={d.active} onChange={(v) => set({ active: v })} label="Active" />
        </div>
      </details>
      <input type="hidden" value={uid()} readOnly />
    </Modal>
  );
}
