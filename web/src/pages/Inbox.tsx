import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Send, PauseCircle, PlayCircle, Search, Clock, GitBranch, ExternalLink, Paperclip, X, UserRound } from 'lucide-react';
import { api, qs, timeAgo, fmtDate } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Avatar, Badge, Spinner, TagInput, useToast } from '../components/ui';
import { UploadButton } from '../components/MessageEditor';

export function InboxPage() {
  const { contactId } = useParams();
  const { accountId } = useAccounts();
  const [search, setSearch] = useState('');
  const [unread, setUnread] = useState(false);
  const nav = useNavigate();
  const convos = useQuery({
    queryKey: ['conversations', accountId, search, unread],
    queryFn: () => api.get<any[]>(`/conversations${qs({ account_id: accountId, search, unread: unread || undefined, limit: 100 })}`),
    refetchInterval: 8000,
  });
  return (
    <div className="h-full flex">
      <div className={`w-full md:w-80 shrink-0 border-r border-line bg-white flex flex-col ${contactId ? 'hidden md:flex' : 'flex'}`}>
        <div className="p-3 border-b border-line space-y-2">
          <div className="flex items-center justify-between">
            <h1 className="font-semibold text-lg">Inbox</h1>
            <label className="text-xs flex items-center gap-1.5 text-muted">
              <input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} /> Unread
            </label>
          </div>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-2.5 text-muted" />
            <input className="input pl-8" placeholder="Search people" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto">
          {convos.isLoading && <div className="p-4"><Spinner /></div>}
          {convos.data?.length === 0 && <p className="text-sm text-muted p-4">No conversations yet. They appear when people DM your account or tap an automation.</p>}
          {convos.data?.map((c) => (
            <button
              key={c.id}
              onClick={() => nav(`/inbox/${c.id}`)}
              className={`w-full text-left flex items-center gap-3 px-3 py-3 border-b border-line/60 hover:bg-paper ${c.id === contactId ? 'bg-accent-soft' : ''}`}
            >
              <Avatar src={c.profile_pic} name={c.username ?? c.name} size={38} />
              <div className="flex-1 min-w-0">
                <div className="flex justify-between gap-2">
                  <span className={`text-sm truncate ${c.unread_count ? 'font-semibold' : 'font-medium'}`}>{c.username ? `@${c.username}` : c.name ?? 'Instagram user'}</span>
                  <span className="text-[11px] text-muted shrink-0">{timeAgo(c.last_interaction_at)}</span>
                </div>
                <div className="flex justify-between gap-2 items-center">
                  <span className="text-xs text-muted truncate">{c.last_message_preview}</span>
                  {c.unread_count > 0 && <span className="w-2 h-2 rounded-full bg-accent shrink-0" />}
                </div>
                {!accountId && <div className="text-[10px] text-muted mt-0.5">via @{c.account_username}</div>}
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className={`flex-1 min-w-0 ${contactId ? 'flex' : 'hidden md:flex'}`}>
        {contactId ? <Conversation key={contactId} contactId={contactId} /> : <div className="m-auto text-sm text-muted">Pick a conversation</div>}
      </div>
    </div>
  );
}

function Bubble({ m }: { m: any }) {
  const out = m.direction === 'out';
  const atts: any[] = Array.isArray(m.attachments) ? m.attachments : [];
  const tpl = m.payload?.attachment?.payload;
  const buttons: any[] = tpl?.buttons ?? [];
  const qrs: any[] = m.payload?.quick_replies ?? [];
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className="max-w-[75%]">
        <div className={`rounded-2xl px-3.5 py-2 text-sm whitespace-pre-wrap break-words ${out ? (m.status === 'failed' ? 'bg-red-50 text-bad border border-red-200' : 'bg-ink text-white') : 'bg-white border border-line'}`}>
          {m.kind === 'story_mention' && <div className="text-[11px] opacity-70 mb-1">Mentioned you in their story</div>}
          {m.kind === 'story_reply' && <div className="text-[11px] opacity-70 mb-1">Replied to your story</div>}
          {m.kind === 'comment_reply' && <div className="text-[11px] opacity-70 mb-1">Private reply to a comment</div>}
          {m.kind === 'postback' && <div className="text-[11px] opacity-70 mb-1">Tapped a button</div>}
          {atts.map((a, i) =>
            a.payload?.url && ['image', 'story_mention', 'share', 'ig_reel', 'reel'].includes(a.type) ? (
              <a key={i} href={a.payload.url} target="_blank" rel="noreferrer" className="block mb-1">
                <img src={a.payload.url} alt="" className="rounded-lg max-h-56" />
              </a>
            ) : a.payload?.url ? (
              <a key={i} href={a.payload.url} target="_blank" rel="noreferrer" className="underline block text-xs mb-1">[{a.type}]</a>
            ) : null,
          )}
          {m.text}
          {buttons.length > 0 && (
            <div className="mt-2 space-y-1">
              {buttons.map((b, i) => (
                <div key={i} className={`text-center text-xs rounded-lg py-1 ${out ? 'bg-white/15' : 'bg-paper'}`}>{b.title}</div>
              ))}
            </div>
          )}
        </div>
        {qrs.length > 0 && (
          <div className="flex flex-wrap gap-1 justify-end mt-1">
            {qrs.map((q, i) => <span key={i} className="chip border border-accent/40 text-accent-2">{q.title}</span>)}
          </div>
        )}
        <div className={`text-[10px] text-muted mt-0.5 ${out ? 'text-right' : ''}`} title={fmtDate(m.created_at)}>
          {timeAgo(m.created_at)}
          {out && m.source !== 'inbox' && ` · ${m.source.replace('_', ' ')}`}
          {m.status === 'failed' && <span className="text-bad"> · failed: {m.error}</span>}
        </div>
      </div>
    </div>
  );
}

function Conversation({ contactId }: { contactId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState('');
  const [media, setMedia] = useState<{ url: string; type: string } | null>(null);
  const [humanAgent, setHumanAgent] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const contact = useQuery({ queryKey: ['contact', contactId], queryFn: () => api.get(`/contacts/${contactId}`), refetchInterval: 15000 });
  const messages = useQuery({ queryKey: ['messages', contactId], queryFn: () => api.get<any[]>(`/contacts/${contactId}/messages?limit=100`), refetchInterval: 5000 });
  const flows = useQuery({ queryKey: ['flows'], queryFn: () => api.get<any[]>('/flows') });
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<any[]>('/tags') });

  useEffect(() => {
    api.post(`/contacts/${contactId}/read`).then(() => qc.invalidateQueries({ queryKey: ['conversations'] }));
  }, [contactId, qc]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.data?.length]);

  const send = useMutation({
    mutationFn: () =>
      api.post(`/contacts/${contactId}/messages`, {
        message: { text: text.trim() || undefined, media: media ? [media] : undefined },
        human_agent: humanAgent,
      }),
    onSuccess: () => {
      setText('');
      setMedia(null);
      qc.invalidateQueries({ queryKey: ['messages', contactId] });
      qc.invalidateQueries({ queryKey: ['conversations'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const update = useMutation({
    mutationFn: (patch: any) => api.patch(`/contacts/${contactId}`, patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['contact', contactId] }),
    onError: (e: Error) => toast.error(e.message),
  });
  const startFlow = useMutation({
    mutationFn: (flow_id: string) => api.post(`/contacts/${contactId}/start-flow`, { flow_id }),
    onSuccess: () => {
      toast.ok('Flow started');
      setTimeout(() => qc.invalidateQueries({ queryKey: ['messages', contactId] }), 800);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const c = contact.data;
  const paused = c?.automation_paused_until && new Date(c.automation_paused_until) > new Date();
  const lastIn = c?.last_inbound_at ? new Date(c.last_inbound_at).getTime() : 0;
  const hoursLeft = lastIn ? Math.max(0, 24 - (Date.now() - lastIn) / 3600_000) : 0;
  const canHumanAgent = lastIn && Date.now() - lastIn < 7 * 86400_000;

  return (
    <div className="flex-1 flex min-w-0">
      <div className="flex-1 flex flex-col min-w-0 bg-paper">
        <div className="flex items-center gap-3 px-4 py-3 bg-white border-b border-line">
          <Link to="/inbox" className="md:hidden btn-ghost btn-sm"><X size={16} /></Link>
          <Avatar src={c?.profile_pic} name={c?.username ?? c?.name} size={36} />
          <div className="flex-1 min-w-0">
            <div className="font-medium truncate">{c?.username ? `@${c.username}` : c?.name ?? '…'}</div>
            <div className="text-xs text-muted flex items-center gap-1">
              <Clock size={11} />
              {c?.in_window ? `${hoursLeft.toFixed(0)}h left to reply` : 'Outside the 24h window'}
            </div>
          </div>
          {c?.username && (
            <a href={`https://instagram.com/${c.username}`} target="_blank" rel="noreferrer" className="btn-ghost btn-sm" title="Open profile"><ExternalLink size={15} /></a>
          )}
          <button type="button" className="xl:hidden btn-ghost btn-sm" title="Contact details" aria-label="Contact details" onClick={() => setShowInfo(true)}><UserRound size={16} /></button>
          <button
            className={paused ? 'btn-accent btn-sm' : 'btn-outline btn-sm'}
            onClick={() => update.mutate({ pause_automation_minutes: paused ? null : 24 * 60 })}
            title="Pausing stops automations for this person so you can chat yourself"
          >
            {paused ? <><PlayCircle size={14} /> Resume bot</> : <><PauseCircle size={14} /> Pause bot</>}
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {messages.isLoading && <Spinner />}
          {messages.data?.map((m) => <Bubble key={m.id} m={m} />)}
          <div ref={bottom} />
        </div>
        <form
          className="bg-white border-t border-line p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim() || media) send.mutate();
          }}
        >
          {!c?.in_window && (
            <div className="text-xs mb-2 flex items-center gap-2 text-warn">
              Instagram only allows replies within 24 hours of their last message.
              {canHumanAgent && (
                <label className="flex items-center gap-1 text-ink">
                  <input type="checkbox" checked={humanAgent} onChange={(e) => setHumanAgent(e.target.checked)} /> Send as human agent (7 days, needs Meta approval)
                </label>
              )}
            </div>
          )}
          {media && (
            <div className="flex items-center gap-2 text-xs mb-2">
              <Badge tone="blue">{media.type}</Badge>
              <span className="truncate">{media.url}</span>
              <button type="button" onClick={() => setMedia(null)} aria-label="Remove attachment"><X size={12} /></button>
            </div>
          )}
          <div className="flex gap-2 items-end">
            <textarea
              className="input resize-none"
              rows={2}
              placeholder="Write a reply…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (text.trim() || media) send.mutate();
                }
              }}
            />
            <div className="flex flex-col gap-1">
              <UploadButton label="" onUploaded={(url, mime) => setMedia({ url, type: mime.startsWith('image') ? 'image' : mime.startsWith('video') ? 'video' : mime.startsWith('audio') ? 'audio' : 'file' })} />
              <button className="btn-accent btn-sm" disabled={send.isPending || (!text.trim() && !media)} aria-label="Send">
                {send.isPending ? <Spinner /> : <Send size={14} />}
              </button>
            </div>
          </div>
          <div className="text-[10px] text-muted mt-1 flex items-center gap-1"><Paperclip size={10} /> Enter to send, Shift+Enter for a new line</div>
        </form>
      </div>
      {showInfo && <div className="xl:hidden fixed inset-0 bg-black/30 z-40" onClick={() => setShowInfo(false)} />}
      <aside className={`${showInfo ? 'fixed inset-y-0 right-0 z-50 w-[85vw] max-w-xs shadow-xl block' : 'hidden'} xl:static xl:z-auto xl:shadow-none xl:block xl:w-72 shrink-0 border-l border-line bg-white p-4 overflow-y-auto`}>
        {showInfo && <div className="xl:hidden flex justify-end -mt-1 mb-2"><button type="button" className="btn-ghost btn-sm" aria-label="Close details" onClick={() => setShowInfo(false)}><X size={16} /></button></div>}
        {c && (
          <div className="space-y-5 text-sm">
            <div className="text-center">
              <div className="flex justify-center"><Avatar src={c.profile_pic} name={c.username ?? c.name} size={64} /></div>
              <div className="font-semibold mt-2">{c.name ?? c.username}</div>
              {c.username && <div className="text-muted text-xs">@{c.username}</div>}
              <div className="flex justify-center gap-1 mt-2 flex-wrap">
                {c.is_follower === true && <Badge tone="green">follows you</Badge>}
                {c.is_follower === false && <Badge>not following</Badge>}
                {c.follower_count != null && <Badge>{c.follower_count.toLocaleString()} followers</Badge>}
              </div>
            </div>
            <div>
              <div className="label">Tags</div>
              <TagInput
                value={c.tags.map((t: any) => t.name)}
                suggestions={(tags.data ?? []).map((t) => t.name)}
                placeholder="Add tag"
                onChange={(next) => {
                  const cur = c.tags.map((t: any) => t.name);
                  update.mutate({ add_tags: next.filter((t) => !cur.includes(t)), remove_tags: cur.filter((t: string) => !next.includes(t)) });
                }}
              />
            </div>
            <div>
              <div className="label">Custom fields</div>
              {Object.keys(c.custom_fields ?? {}).length === 0 ? <p className="text-xs text-muted">None yet</p> : (
                <dl className="text-xs space-y-1">
                  {Object.entries(c.custom_fields).map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-2"><dt className="text-muted font-mono">{k}</dt><dd className="truncate">{String(v)}</dd></div>
                  ))}
                </dl>
              )}
            </div>
            <div>
              <div className="label">Notes</div>
              <textarea className="input text-xs" rows={3} defaultValue={c.notes} onBlur={(e) => e.target.value !== c.notes && update.mutate({ notes: e.target.value })} />
            </div>
            <div>
              <div className="label">Send a flow</div>
              <select className="input" defaultValue="" onChange={(e) => { if (e.target.value) { startFlow.mutate(e.target.value); e.target.value = ''; } }} disabled={!c.in_window}>
                <option value="">{c.in_window ? 'Choose a flow…' : 'Outside 24h window'}</option>
                {(flows.data ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            </div>
            {c.recent_runs?.length > 0 && (
              <div>
                <div className="label">Recent flows</div>
                <ul className="space-y-1">
                  {c.recent_runs.map((r: any) => (
                    <li key={r.id} className="flex items-center gap-1.5 text-xs">
                      <GitBranch size={11} className="text-muted" />
                      <span className="flex-1 truncate">{r.flow_name}</span>
                      <Badge tone={r.status === 'done' ? 'green' : r.status === 'failed' ? 'red' : 'amber'}>{r.status.replace('_', ' ')}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="text-[11px] text-muted space-y-0.5">
              <div>First seen {fmtDate(c.created_at)} via {c.first_source ?? '—'}</div>
              <div>Subscribed to broadcasts: {c.subscribed ? 'yes' : 'no'} · <button className="underline" onClick={() => update.mutate({ subscribed: !c.subscribed })}>{c.subscribed ? 'unsubscribe' : 'subscribe'}</button></div>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
