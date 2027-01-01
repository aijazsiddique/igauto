import { FormEvent, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, Trash2, XCircle, RotateCcw, ExternalLink, Music2, MessageSquare, EyeOff, Eye, Heart, Reply, ShieldCheck, Webhook, Pencil } from 'lucide-react';
import { api, currentWorkspaceId, fmtDate, qs, timeAgo } from '../lib/api';
import { useWorkspace } from '../lib/workspace';
import { Avatar, Badge, CopyField, Empty, Field, Loading, Modal, PageHeader, Spinner, Tabs, TagInput, Toggle, statusTone, useToast } from '../components/ui';
import { UploadButton } from '../components/MessageEditor';

export interface TTAccount {
  id: string;
  username: string;
  display_name: string | null;
  profile_image: string | null;
  is_business_account: boolean | null;
  has_advanced_access: boolean | null;
  followers_count: number | null;
  total_likes: string | number | null;
  videos_count: number | null;
  status: string;
  status_message: string | null;
  missing_scopes: string[];
  post_tracking: boolean;
  automation_enabled: boolean;
  profile_url: string | null;
  last_synced_at: string | null;
}

const ACC_KEY = 'igauto.tiktokAccount';

function useTTAccounts() {
  const q = useQuery({ queryKey: ['tt-accounts'], queryFn: () => api.get<TTAccount[]>('/tiktok/accounts') });
  const [chosen, setChosen] = useState<string>(() => localStorage.getItem(ACC_KEY) ?? '');
  const list = q.data ?? [];
  const accountId = list.some((a) => a.id === chosen) ? chosen : list[0]?.id ?? '';
  const choose = (id: string) => {
    setChosen(id);
    localStorage.setItem(ACC_KEY, id);
  };
  return { accounts: list, isLoading: q.isLoading, accountId, account: list.find((a) => a.id === accountId), choose };
}
type Accs = ReturnType<typeof useTTAccounts>;

function Picker({ accs }: { accs: Accs }) {
  if (accs.accounts.length <= 1) return null;
  return (
    <select className="input w-auto" value={accs.accountId} onChange={(e) => accs.choose(e.target.value)} aria-label="TikTok account">
      {accs.accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
    </select>
  );
}

const TABS = [
  { id: 'posts', label: 'Posts' },
  { id: 'analytics', label: 'Analytics' },
  { id: 'comments', label: 'Comments' },
  { id: 'auto', label: 'Auto-replies' },
  { id: 'accounts', label: 'Accounts & setup' },
];

const num = (v: unknown) => (v === null || v === undefined ? '—' : Number(v).toLocaleString());
const pct = (v: unknown) => (v === null || v === undefined ? '—' : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`);

export function TikTokPage() {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const qc = useQueryClient();
  const accs = useTTAccounts();
  const tab = TABS.some((t) => t.id === params.get('tab')) ? params.get('tab')! : accs.accounts.length || accs.isLoading ? 'posts' : 'accounts';
  const [composer, setComposer] = useState<any | null>(null);

  useEffect(() => {
    const e = params.get('error');
    const c = params.get('connected');
    if (e) toast.error(e);
    if (c) {
      toast.ok(`TikTok account @${c} connected`);
      qc.invalidateQueries({ queryKey: ['tt-accounts'] });
    }
    if (e || c) {
      const next = new URLSearchParams(params);
      ['error', 'connected', 'workspace'].forEach((k) => next.delete(k));
      setParams(next, { replace: true });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      <PageHeader
        title="TikTok"
        subtitle="Schedule videos and photo posts, see how they do, answer comments and set up comment auto-replies. TikTok competitors are on the Competitors page."
        actions={
          <button className="btn-accent" onClick={() => setComposer({})} disabled={!accs.accounts.length}>
            <Plus size={15} /> New TikTok post
          </button>
        }
      />
      <Tabs tabs={TABS} value={tab} onChange={(id) => setParams({ tab: id })} />
      {tab === 'posts' && <PostsTab accs={accs} onOpen={setComposer} />}
      {tab === 'analytics' && <AnalyticsTab accs={accs} />}
      {tab === 'comments' && <CommentsTab accs={accs} />}
      {tab === 'auto' && <AutoRepliesTab accs={accs} />}
      {tab === 'accounts' && <AccountsTab />}
      {composer && <Composer seed={composer} accs={accs} onClose={() => setComposer(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- posts

const STATUS_LABEL: Record<string, string> = { sent_to_inbox: 'sent to TikTok inbox', processing: 'TikTok is processing' };

function PostsTab({ accs, onOpen }: { accs: Accs; onOpen: (seed: any) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const posts = useQuery({
    queryKey: ['tt-posts', accs.accountId, status],
    queryFn: () => api.get<any[]>(`/tiktok/posts${qs({ account_id: accs.accountId, status })}`),
    enabled: !!accs.accountId,
    refetchInterval: (q) => ((q.state.data ?? []).some((p: any) => ['publishing', 'processing'].includes(p.status)) ? 5000 : false),
  });
  const act = useMutation({
    mutationFn: ({ id, what }: { id: string; what: 'cancel' | 'retry' | 'delete' }) => (what === 'delete' ? api.del(`/tiktok/posts/${id}`) : api.post(`/tiktok/posts/${id}/${what}`)),
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ['tt-posts'] }); toast.ok(r?.note ?? 'Done'); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (accs.isLoading) return <Loading />;
  if (!accs.accounts.length) return <Empty icon={<Music2 />} title="No TikTok account yet">Connect one on the Accounts &amp; setup tab.</Empty>;
  return (
    <div className="card">
      <div className="p-4 flex flex-wrap items-center gap-2 border-b border-line">
        <Picker accs={accs} />
        <select className="input w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All posts</option>
          {['scheduled', 'processing', 'published', 'sent_to_inbox', 'failed', 'cancelled'].map((s) => <option key={s} value={s}>{STATUS_LABEL[s] ?? s}</option>)}
        </select>
      </div>
      {posts.isLoading ? <Loading /> : !posts.data?.length ? (
        <div className="p-6 text-sm text-muted">No TikTok posts yet.</div>
      ) : (
        <div className="divide-y divide-line">
          {posts.data.map((p) => (
            <div key={p.id} className="p-4 flex gap-3">
              <div className="w-14 h-20 rounded-md bg-slate-100 overflow-hidden shrink-0 flex items-center justify-center text-xs text-muted">
                {p.post_type === 'photo' ? <img src={p.media_urls[p.photo_cover_index ?? 0]} alt="" className="w-full h-full object-cover" /> : <Music2 size={18} />}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge tone={statusTone(p.status === 'sent_to_inbox' ? 'published' : p.status === 'processing' ? 'publishing' : p.status)}>{STATUS_LABEL[p.status] ?? p.status}</Badge>
                  <span className="font-medium">{p.post_type === 'photo' ? `Photo post (${p.media_urls.length})` : 'Video'}</span>
                  <span className="text-muted">@{p.account_username} · {fmtDate(p.published_at ?? p.scheduled_at)}</span>
                  {p.is_ai_generated && <Badge tone="purple">AI label</Badge>}
                  {p.is_branded_content && <Badge tone="amber">Paid partnership</Badge>}
                  {p.is_brand_organic && !p.is_branded_content && <Badge tone="amber">Promotional</Badge>}
                  {p.upload_to_draft && <Badge tone="gray">draft</Badge>}
                  {p.source === 'mcp' && <Badge tone="blue">agent</Badge>}
                </div>
                {p.caption && <div className="text-sm mt-1 line-clamp-2 whitespace-pre-line">{p.caption}</div>}
                {p.error && <div className="text-xs text-bad mt-1">{p.error}</div>}
                {p.first_comment && (
                  <div className="text-xs text-muted mt-1">
                    First comment: <span className="text-ink">{p.first_comment}</span>{' '}
                    {p.first_comment_status === 'posted' ? <Badge tone="green">posted</Badge> : p.first_comment_status === 'failed' ? <span className="text-bad">failed: {p.first_comment_error}</span> : p.first_comment_status === 'pending' ? <Badge tone="blue">posting</Badge> : null}
                  </div>
                )}
              </div>
              <div className="flex items-start gap-1">
                {p.share_url && <a className="btn-ghost btn-sm" href={p.share_url} target="_blank" rel="noreferrer" title="Open on TikTok"><ExternalLink size={13} /></a>}
                {p.status === 'scheduled' && <button className="btn-ghost btn-sm" onClick={() => onOpen({ post: p })} title="Edit"><Pencil size={13} /></button>}
                {p.status === 'scheduled' && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, what: 'cancel' })} title="Cancel"><XCircle size={13} /></button>}
                {(p.status === 'failed' || p.status === 'cancelled') && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, what: 'retry' })} title="Try again now"><RotateCcw size={13} /></button>}
                {!['publishing', 'processing'].includes(p.status) && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Remove this post from igauto? A published post stays on TikTok.') && act.mutate({ id: p.id, what: 'delete' })} title="Remove"><Trash2 size={13} /></button>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const PRIVACY_LABEL: Record<string, string> = {
  PUBLIC_TO_EVERYONE: 'Everyone',
  MUTUAL_FOLLOW_FRIENDS: 'Friends',
  FOLLOWER_OF_CREATOR: 'Followers',
  SELF_ONLY: 'Only me',
};

function localInput(d: Date) {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  return z.toISOString().slice(0, 16);
}

function Composer({ seed, accs, onClose }: { seed: any; accs: Accs; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const editing = seed.post;
  const [accountId, setAccountId] = useState<string>(editing?.account_id ?? accs.accountId);
  const [type, setType] = useState<'video' | 'photo'>(editing?.post_type ?? 'video');
  const [media, setMedia] = useState<string[]>(editing?.media_urls ?? []);
  const [caption, setCaption] = useState<string>(editing?.caption ?? '');
  const [title, setTitle] = useState<string>(editing?.title ?? '');
  const [privacy, setPrivacy] = useState<string>(editing?.privacy_level ?? '');
  const [cover, setCover] = useState<number>(editing?.photo_cover_index ?? 0);
  const [allowComment, setAllowComment] = useState<boolean>(editing ? !editing.disable_comment : false);
  const [allowDuet, setAllowDuet] = useState<boolean>(editing ? !editing.disable_duet : false);
  const [allowStitch, setAllowStitch] = useState<boolean>(editing ? !editing.disable_stitch : false);
  const [music, setMusic] = useState<boolean>(editing?.auto_add_music ?? false);
  const [ai, setAi] = useState<boolean>(editing?.is_ai_generated ?? false);
  const [disclose, setDisclose] = useState<boolean>(!!(editing?.is_brand_organic || editing?.is_branded_content));
  const [yourBrand, setYourBrand] = useState<boolean>(editing?.is_brand_organic ?? false);
  const [branded, setBranded] = useState<boolean>(editing?.is_branded_content ?? false);
  const [draft, setDraft] = useState<boolean>(editing?.upload_to_draft ?? false);
  const [when, setWhen] = useState<'now' | 'later'>(editing ? 'later' : 'now');
  const [at, setAt] = useState<string>(localInput(editing ? new Date(editing.scheduled_at) : new Date(Date.now() + 3600_000)));
  const [firstComment, setFirstComment] = useState<string>(editing?.first_comment ?? '');
  const [url, setUrl] = useState('');
  const acc = accs.accounts.find((a) => a.id === accountId);
  // TikTok: read the creator's current settings every time the post screen opens
  const settings = useQuery({ queryKey: ['tt-publish-settings', accountId], queryFn: () => api.get(`/tiktok/accounts/${accountId}/publish-settings`), enabled: !!accountId, staleTime: 0 });
  const s = settings.data;

  useEffect(() => {
    if (branded && privacy === 'SELF_ONLY') setPrivacy('');
  }, [branded, privacy]);

  const discloseOk = !disclose || yourBrand || branded;
  const save = useMutation({
    mutationFn: () => {
      const body: any = {
        caption,
        title: type === 'photo' ? title || undefined : undefined,
        privacy_level: type === 'photo' && privacy ? privacy : undefined,
        photo_cover_index: type === 'photo' ? cover : undefined,
        disable_comment: !allowComment,
        disable_duet: type === 'video' ? !allowDuet : undefined,
        disable_stitch: type === 'video' ? !allowStitch : undefined,
        auto_add_music: type === 'photo' ? music : undefined,
        is_ai_generated: ai,
        is_brand_organic: disclose && yourBrand,
        is_branded_content: disclose && branded,
        upload_to_draft: draft,
        scheduled_at: when === 'later' ? new Date(at).toISOString() : undefined,
        first_comment: firstComment.trim() || (editing ? '' : undefined),
      };
      if (editing) return api.patch(`/tiktok/posts/${editing.id}`, body);
      return api.post('/tiktok/posts', { ...body, account_id: accountId, post_type: type, media_urls: media });
    },
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['tt-posts'] });
      toast.ok(editing ? 'Post updated' : when === 'now' ? 'Sent to TikTok. It can take a few minutes to appear on the profile.' : 'Scheduled');
      for (const n of r?.notes ?? []) toast.error(n);
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const needPrivacy = type === 'photo' && !draft && !privacy;
  const canPost = !!accountId && (editing || media.length) && discloseOk && !needPrivacy && !save.isPending;
  const disabledHint = !discloseOk ? 'Say whether the post promotes yourself, a third party, or both.' : needPrivacy ? 'Choose who can see the photo post.' : '';

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={editing ? 'Edit TikTok post' : 'New TikTok post'}
      footer={
        <>
          <button className="btn-outline" onClick={onClose}>Close</button>
          <button className="btn-accent" disabled={!canPost} title={disabledHint} onClick={() => save.mutate()}>
            {save.isPending ? <Spinner /> : editing ? 'Save' : draft ? 'Send to TikTok inbox' : when === 'now' ? 'Post now' : 'Schedule'}
          </button>
        </>
      }
    >
      <div className="grid md:grid-cols-2 gap-5">
        <div className="space-y-3">
          {!editing && (
            <Field label="Account">
              <select className="input" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accs.accounts.map((a) => <option key={a.id} value={a.id}>{a.display_name ? `${a.display_name} (@${a.username})` : `@${a.username}`}</option>)}
              </select>
            </Field>
          )}
          {acc && <div className="text-xs text-muted">Posting to <strong className="text-ink">{acc.display_name || acc.username}</strong> (@{acc.username})</div>}
          {!editing && (
            <Field label="Type">
              <div className="flex gap-3 text-sm">
                <label className="flex items-center gap-1.5"><input type="radio" checked={type === 'video'} onChange={() => { setType('video'); setMedia([]); }} /> Video</label>
                <label className="flex items-center gap-1.5"><input type="radio" checked={type === 'photo'} onChange={() => { setType('photo'); setMedia([]); }} /> Photo post (1-35 photos)</label>
              </div>
            </Field>
          )}
          {!editing && (
            <Field label={type === 'video' ? 'Video' : 'Photos'} hint={type === 'video' ? `MP4, MOV or WebM, 3 seconds to ${s?.max_video_post_duration_sec ? Math.round(s.max_video_post_duration_sec / 60) + ' minutes' : '10 minutes'}, 23-60 FPS.` : 'JPG or WebP, up to 1080x1920.'}>
              <div className="space-y-2">
                {media.map((m, i) => (
                  <div key={m} className="flex items-center gap-2 text-xs">
                    {type === 'photo' && <input type="radio" name="cover" checked={cover === i} onChange={() => setCover(i)} title="Cover" />}
                    <span className="truncate flex-1 font-mono">{m}</span>
                    <button className="btn-ghost btn-sm" onClick={() => setMedia(media.filter((x) => x !== m))}><XCircle size={12} /></button>
                  </div>
                ))}
                {type === 'photo' && media.length > 1 && <div className="text-xs text-muted">The selected circle is the cover photo.</div>}
                {(type === 'photo' ? media.length < 35 : media.length < 1) && (
                  <div className="flex gap-2">
                    <input className="input text-xs" placeholder="Or paste a Google Drive / Dropbox link" value={url} onChange={(e) => setUrl(e.target.value)} />
                    <button className="btn-outline btn-sm" disabled={!url.trim()} onClick={() => { setMedia([...media, url.trim()]); setUrl(''); }}>Add</button>
                    <UploadButton accept={type === 'video' ? 'video/mp4,video/quicktime,video/webm' : 'image/jpeg,image/webp'} onUploaded={(u) => setMedia([...media, u])} />
                  </div>
                )}
              </div>
            </Field>
          )}
          {type === 'photo' && (
            <Field label="Title (optional)"><input className="input" maxLength={90} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
          )}
          <Field label="Caption" hint={`${caption.length} / ${type === 'video' ? 2200 : 4000}. #hashtags and @mentions are fine.`}>
            <textarea className="input" rows={5} maxLength={type === 'video' ? 2200 : 4000} value={caption} onChange={(e) => setCaption(e.target.value)} />
          </Field>
          <Field label="First comment (optional)" hint="Posted by the account right after the post goes public. TikTok's API can't pin it; pin it in the app.">
            <textarea className="input" rows={2} maxLength={1200} value={firstComment} onChange={(e) => setFirstComment(e.target.value)} disabled={draft} />
          </Field>
        </div>
        <div className="space-y-3">
          {settings.isLoading ? <Loading /> : settings.error ? <div className="text-sm text-bad">{(settings.error as Error).message}</div> : null}
          {type === 'photo' && !draft && (
            <Field label="Who can see this post" hint="TikTok asks you to choose every time.">
              <select className="input" value={privacy} onChange={(e) => setPrivacy(e.target.value)}>
                <option value="">Choose…</option>
                {(s?.privacy_level_options ?? []).map((o: string) => (
                  <option key={o} value={o} disabled={branded && o === 'SELF_ONLY'} title={branded && o === 'SELF_ONLY' ? 'Branded content visibility cannot be set to private.' : ''}>{PRIVACY_LABEL[o] ?? o}</option>
                ))}
              </select>
            </Field>
          )}
          {type === 'video' && !draft && <div className="text-xs rounded-lg bg-slate-50 p-3">Videos posted through TikTok's business API are <strong>public</strong>. To check it first, turn on "Send to my TikTok inbox" and post it from the app.</div>}
          <div className="space-y-2">
            <div className="text-sm font-medium">Allow people to</div>
            <Toggle checked={allowComment && !s?.comment_disabled} onChange={setAllowComment} disabled={!!s?.comment_disabled || draft} label={`Comment${s?.comment_disabled ? ' (turned off in your TikTok settings)' : ''}`} />
            {type === 'video' && <Toggle checked={allowDuet && !s?.duet_disabled} onChange={setAllowDuet} disabled={!!s?.duet_disabled || draft} label={`Duet${s?.duet_disabled ? ' (turned off in your TikTok settings)' : ''}`} />}
            {type === 'video' && <Toggle checked={allowStitch && !s?.stitch_disabled} onChange={setAllowStitch} disabled={!!s?.stitch_disabled || draft} label={`Stitch${s?.stitch_disabled ? ' (turned off in your TikTok settings)' : ''}`} />}
            {type === 'photo' && <Toggle checked={music} onChange={setMusic} disabled={draft} label="Let TikTok add music" />}
          </div>
          <Toggle checked={ai} onChange={setAi} disabled={draft} label='AI-generated content ("Creator labeled as AI-generated", can not be removed later)' />
          <div className="rounded-lg border border-line p-3 space-y-2">
            <Toggle checked={disclose} onChange={(v) => { setDisclose(v); if (!v) { setYourBrand(false); setBranded(false); } }} disabled={draft} label="Disclose post content (promotes a brand, product or service)" />
            {disclose && (
              <div className="pl-2 space-y-1 text-sm">
                <label className="flex items-center gap-2"><input type="checkbox" checked={yourBrand} onChange={(e) => setYourBrand(e.target.checked)} /> Your brand</label>
                <label className="flex items-center gap-2"><input type="checkbox" checked={branded} onChange={(e) => setBranded(e.target.checked)} /> Branded content</label>
                <div className="text-xs text-muted">
                  {branded ? "Your post will be labeled as 'Paid partnership'." : yourBrand ? "Your post will be labeled as 'Promotional content'." : 'Say whether the post promotes yourself, a third party, or both.'}
                </div>
              </div>
            )}
          </div>
          <Toggle checked={draft} onChange={setDraft} label="Send to my TikTok inbox instead (finish and post it in the TikTok app)" />
          <Field label="When">
            <div className="flex gap-3 text-sm mb-2">
              <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Now</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Later</label>
            </div>
            {when === 'later' && <input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />}
          </Field>
          <p className="text-xs text-muted">
            By posting, you agree to TikTok's {branded ? 'Branded Content Policy and ' : ''}Music Usage Confirmation. It can take a few minutes for the post to appear on the profile.
          </p>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- analytics

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="text-xl font-semibold mt-1">{value}</div>
      {sub && <div className="text-xs text-muted mt-0.5">{sub}</div>}
    </div>
  );
}

function Bars({ rows, k }: { rows: any[]; k: string }) {
  const max = Math.max(1, ...rows.map((r) => Number(r[k]) || 0));
  return (
    <div className="flex items-end gap-[2px] h-28">
      {rows.map((r) => (
        <div key={r.date} className="flex-1 bg-accent/70 rounded-t" style={{ height: `${((Number(r[k]) || 0) / max) * 100}%` }} title={`${r.date}: ${num(r[k])}`} />
      ))}
    </div>
  );
}

function AnalyticsTab({ accs }: { accs: Accs }) {
  const toast = useToast();
  const [days, setDays] = useState(28);
  const [sort, setSort] = useState('recent');
  const [open, setOpen] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const ins = useQuery({ queryKey: ['tt-insights', accs.accountId, days, refresh], queryFn: () => api.get(`/tiktok/accounts/${accs.accountId}/insights${qs({ days, refresh: refresh ? 'true' : undefined })}`), enabled: !!accs.accountId });
  const vids = useQuery({ queryKey: ['tt-videos', accs.accountId, sort, refresh], queryFn: () => api.get(`/tiktok/accounts/${accs.accountId}/videos${qs({ sort, limit: 50, refresh: refresh ? 'true' : undefined })}`), enabled: !!accs.accountId });
  useEffect(() => {
    if (ins.error) toast.error((ins.error as Error).message);
  }, [ins.error]); // eslint-disable-line react-hooks/exhaustive-deps
  if (accs.isLoading) return <Loading />;
  if (!accs.accounts.length) return <Empty icon={<Music2 />} title="No TikTok account yet">Connect one on the Accounts &amp; setup tab.</Empty>;
  const d = ins.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Picker accs={accs} />
        <select className="input w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 14, 28, 60].map((n) => <option key={n} value={n}>Last {n} days</option>)}
        </select>
        <button className="btn-outline btn-sm" onClick={() => setRefresh(Date.now())} disabled={ins.isFetching}><RefreshCw size={13} /> Refresh from TikTok</button>
        <span className="text-xs text-muted">TikTok reports numbers 24-48 hours late. Last read {timeAgo(d?.synced_at)}.</span>
      </div>
      {ins.isLoading ? <Loading /> : d && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
            <Stat label="Followers" value={num(d.followers)} sub={d.totals.net_followers != null ? `${d.totals.net_followers >= 0 ? '+' : ''}${num(d.totals.net_followers)} in period` : undefined} />
            <Stat label="Video views" value={num(d.totals.video_views)} sub={`${num(d.totals.unique_video_views)} unique`} />
            <Stat label="Profile views" value={num(d.totals.profile_views)} />
            <Stat label="Likes" value={num(d.totals.likes)} />
            <Stat label="Comments · shares" value={`${num(d.totals.comments)} · ${num(d.totals.shares)}`} />
            <Stat label="New · lost followers" value={`${num(d.totals.new_followers)} · ${num(d.totals.lost_followers)}`} />
          </div>
          {d.daily.length > 0 && (
            <div className="card p-4">
              <div className="text-sm font-medium mb-2">Video views per day</div>
              <Bars rows={d.daily} k="video_views" />
              <div className="flex justify-between text-xs text-muted mt-1"><span>{d.daily[0]?.date}</span><span>{d.daily.at(-1)?.date}</span></div>
            </div>
          )}
          <div className="grid md:grid-cols-2 gap-4">
            <div className="card p-4 text-sm">
              <div className="font-medium mb-2">Audience</div>
              {d.audience ? (
                <div className="space-y-2">
                  {(['genders', 'ages', 'countries'] as const).map((k) => d.audience[k]?.length ? (
                    <div key={k}><span className="text-muted capitalize">{k}: </span>{d.audience[k].slice(0, 6).map((x: any) => `${x.gender ?? x.age ?? x.country ?? x.city_name} ${Math.round((x.percentage <= 1 ? x.percentage * 100 : x.percentage))}%`).join(' · ')}</div>
                  ) : null)}
                </div>
              ) : <div className="text-muted">{d.audience_note}</div>}
            </div>
            <div className="card p-4 text-sm">
              <div className="font-medium mb-2">When followers are on TikTok (UTC)</div>
              {d.busiest_hours_utc.length ? d.busiest_hours_utc.map((h: any) => <div key={h.hour}>{String(h.hour).padStart(2, '0')}:00 · {num(h.count)}</div>) : <div className="text-muted">No data yet.</div>}
            </div>
          </div>
        </>
      )}
      <div className="card overflow-x-auto">
        <div className="p-4 flex items-center gap-2 border-b border-line">
          <div className="font-medium flex-1">Posts</div>
          <select className="input w-auto" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="recent">Newest</option><option value="views">Most views</option><option value="likes">Most likes</option><option value="shares">Most shares</option><option value="watch">Longest watch time</option>
          </select>
        </div>
        {vids.isLoading ? <Loading /> : !vids.data?.videos?.length ? <div className="p-6 text-sm text-muted">No posts read yet. TikTok needs Analytics turned on in the app, and data starts from that day.</div> : (
          <table className="w-full text-sm">
            <thead className="text-xs text-muted text-left"><tr>
              <th className="p-3">Post</th><th className="p-3">Views</th><th className="p-3">Reach</th><th className="p-3">Avg watch</th><th className="p-3">Full watch</th><th className="p-3">Likes</th><th className="p-3">Shares</th><th className="p-3">Saves</th><th className="p-3">Eng. rate</th><th className="p-3">Follows</th>
            </tr></thead>
            <tbody className="divide-y divide-line">
              {vids.data.videos.map((v: any) => (
                <tr key={v.item_id} className="hover:bg-slate-50 cursor-pointer" onClick={() => setOpen(v.item_id)}>
                  <td className="p-3 max-w-xs"><div className="flex items-center gap-2"><img src={v.thumbnail_url} alt="" className="w-8 h-11 rounded object-cover bg-slate-100" /><div className="min-w-0"><div className="truncate">{v.caption || '(no caption)'}</div><div className="text-xs text-muted">{fmtDate(v.create_time)}</div></div></div></td>
                  <td className="p-3">{num(v.video_views)}</td><td className="p-3">{num(v.reach)}</td>
                  <td className="p-3">{v.average_time_watched != null ? `${Number(v.average_time_watched).toFixed(1)} s` : '—'}{v.avg_watch_share_pct != null && <div className="text-xs text-muted">{pct(v.avg_watch_share_pct)} of video</div>}</td>
                  <td className="p-3">{pct(v.full_watch_rate_pct)}</td><td className="p-3">{num(v.likes)}</td><td className="p-3">{num(v.shares)}</td><td className="p-3">{num(v.favorites)}</td>
                  <td className="p-3">{pct(v.engagement_rate_pct)}</td><td className="p-3">{num(v.new_followers)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {open && <VideoModal accountId={accs.accountId} itemId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function VideoModal({ accountId, itemId, onClose }: { accountId: string; itemId: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['tt-video', accountId, itemId], queryFn: () => api.get(`/tiktok/accounts/${accountId}/videos/${itemId}`) });
  const v = q.data;
  return (
    <Modal open wide onClose={onClose} title="Post insights">
      {q.isLoading ? <Loading /> : q.error ? <div className="text-bad text-sm">{(q.error as Error).message}</div> : v && (
        <div className="space-y-4 text-sm">
          <div className="flex gap-3">
            <img src={v.thumbnail_url} alt="" className="w-20 h-28 rounded object-cover bg-slate-100" />
            <div className="flex-1">
              <div className="whitespace-pre-line">{v.caption}</div>
              <div className="text-xs text-muted mt-1">{fmtDate(v.create_time)} · {v.duration ? `${Number(v.duration).toFixed(0)} s` : ''}</div>
              {v.share_url && <a className="text-xs underline" href={v.share_url} target="_blank" rel="noreferrer">Open on TikTok</a>}
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <Stat label="Views" value={num(v.video_views)} sub={`reach ${num(v.reach)}`} />
            <Stat label="Avg watch time" value={v.average_time_watched != null ? `${Number(v.average_time_watched).toFixed(1)} s` : '—'} sub={v.avg_watch_share_pct != null ? `${pct(v.avg_watch_share_pct)} of the video` : undefined} />
            <Stat label="Watched to the end" value={pct(v.full_watch_rate_pct)} />
            <Stat label="New followers" value={num(v.new_followers)} sub={v.follows_per_1000_views != null ? `${v.follows_per_1000_views} per 1000 views` : undefined} />
            <Stat label="Like rate" value={pct(v.like_rate_pct)} /><Stat label="Share rate" value={pct(v.share_rate_pct)} /><Stat label="Save rate" value={pct(v.save_rate_pct)} /><Stat label="Comment rate" value={pct(v.comment_rate_pct)} />
          </div>
          {v.impression_sources?.length > 0 && (
            <div><div className="font-medium mb-1">Where views came from</div>
              {v.impression_sources.map((s: any) => <div key={s.impression_source} className="flex items-center gap-2"><span className="w-28">{s.impression_source}</span><div className="flex-1 h-2 bg-slate-100 rounded"><div className="h-2 bg-accent rounded" style={{ width: `${(s.percentage <= 1 ? s.percentage * 100 : s.percentage)}%` }} /></div><span className="w-12 text-right">{Math.round(s.percentage <= 1 ? s.percentage * 100 : s.percentage)}%</span></div>)}
            </div>
          )}
          {v.retention?.length > 0 && (
            <div><div className="font-medium mb-1">Retention (viewers still watching)</div>
              <div className="flex items-end gap-[2px] h-20">{v.retention.map((r: any, i: number) => <div key={i} className="flex-1 bg-accent/70 rounded-t" style={{ height: `${Math.min(100, Number(r.percentage) <= 1 ? Number(r.percentage) * 100 : Number(r.percentage))}%` }} title={`${r.second ?? i}s: ${r.percentage}`} />)}</div>
            </div>
          )}
          {v.audience?.countries?.length > 0 && <div><span className="text-muted">Countries: </span>{v.audience.countries.map((c: any) => `${c.country} ${Math.round(c.percentage <= 1 ? c.percentage * 100 : c.percentage)}%`).join(' · ')}</div>}
          {v.timeline?.length > 1 && (
            <div><div className="font-medium mb-1">Views over time (igauto snapshots)</div>
              {v.timeline.slice(-10).map((t: any) => <div key={t.taken_at} className="text-xs">{fmtDate(t.taken_at)} · {num(t.video_views)} views{t.views_per_hour != null ? ` · ${num(t.views_per_hour)}/h` : ''}</div>)}
            </div>
          )}
          {v.notes?.map((n: string) => <div key={n} className="text-xs text-muted">{n}</div>)}
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- comments

function CommentsTab({ accs }: { accs: Accs }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [unanswered, setUnanswered] = useState(false);
  const [replyTo, setReplyTo] = useState<any | null>(null);
  const [text, setText] = useState('');
  const vids = useQuery({ queryKey: ['tt-videos', accs.accountId, 'recent', 0], queryFn: () => api.get(`/tiktok/accounts/${accs.accountId}/videos${qs({ sort: 'recent', limit: 20 })}`), enabled: !!accs.accountId });
  const [video, setVideo] = useState('');
  const list = useQuery({ queryKey: ['tt-comments', accs.accountId, video, unanswered], queryFn: () => api.get<any[]>(`/tiktok/comments${qs({ account_id: accs.accountId, video_id: video, unanswered: unanswered ? 'true' : undefined, limit: 200 })}`), enabled: !!accs.accountId });
  const inv = () => qc.invalidateQueries({ queryKey: ['tt-comments'] });
  const fetchNow = useMutation({ mutationFn: () => api.post(`/tiktok/accounts/${accs.accountId}/videos/${video}/comments/fetch`, { limit: 100 }), onSuccess: () => { inv(); toast.ok('Comments read from TikTok'); }, onError: (e: Error) => toast.error(e.message) });
  const send = useMutation({ mutationFn: () => api.post(`/tiktok/accounts/${accs.accountId}/comments/${replyTo.comment_id}/reply`, { text, video_id: replyTo.video_id }), onSuccess: () => { inv(); setReplyTo(null); setText(''); toast.ok('Reply posted'); }, onError: (e: Error) => toast.error(e.message) });
  const mod = useMutation({ mutationFn: ({ c, action }: { c: any; action: string }) => api.post(`/tiktok/accounts/${accs.accountId}/comments/${c.comment_id}/moderate`, { action, video_id: c.video_id }), onSuccess: () => { inv(); toast.ok('Done'); }, onError: (e: Error) => toast.error(e.message) });
  if (accs.isLoading) return <Loading />;
  if (!accs.accounts.length) return <Empty icon={<Music2 />} title="No TikTok account yet">Connect one on the Accounts &amp; setup tab.</Empty>;
  return (
    <div className="card">
      <div className="p-4 flex flex-wrap items-center gap-2 border-b border-line">
        <Picker accs={accs} />
        <select className="input w-auto max-w-xs" value={video} onChange={(e) => setVideo(e.target.value)}>
          <option value="">All posts</option>
          {(vids.data?.videos ?? []).map((v: any) => <option key={v.item_id} value={v.item_id}>{(v.caption || '(no caption)').slice(0, 50)}</option>)}
        </select>
        {video && <button className="btn-outline btn-sm" onClick={() => fetchNow.mutate()} disabled={fetchNow.isPending}><RefreshCw size={13} /> Read from TikTok</button>}
        <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={unanswered} onChange={(e) => setUnanswered(e.target.checked)} /> Not answered</label>
      </div>
      {list.isLoading ? <Loading /> : !list.data?.length ? <div className="p-6 text-sm text-muted">No comments seen yet. New comments arrive through TikTok's webhook (Settings &gt; TikTok app) or when you press "Read from TikTok" on a post.</div> : (
        <div className="divide-y divide-line">
          {list.data.map((c) => (
            <div key={c.id} className={`p-4 flex gap-3 ${c.parent_comment_id ? 'pl-10' : ''}`}>
              <MessageSquare size={16} className="text-muted mt-1 shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm"><span className="font-medium">{c.owner ? 'You' : c.display_name || c.username || 'someone'}</span>{c.username && !c.owner && <span className="text-muted"> @{c.username}</span>} <span className="text-xs text-muted">· {timeAgo(c.created_at)}</span> {c.status === 'HIDDEN' && <Badge tone="gray">hidden</Badge>}</div>
                <div className="text-sm whitespace-pre-line">{c.text}</div>
                {c.reply_text && <div className="text-xs text-muted mt-1">Replied: {c.reply_text}</div>}
                {c.video_caption && <div className="text-xs text-muted mt-1 truncate">On: {c.video_caption}</div>}
              </div>
              {!c.owner && (
                <div className="flex items-start gap-1">
                  <button className="btn-ghost btn-sm" title="Reply" onClick={() => { setReplyTo(c); setText(''); }}><Reply size={13} /></button>
                  <button className="btn-ghost btn-sm" title="Like" onClick={() => mod.mutate({ c, action: 'like' })}><Heart size={13} /></button>
                  {c.status === 'HIDDEN'
                    ? <button className="btn-ghost btn-sm" title="Unhide" onClick={() => mod.mutate({ c, action: 'unhide' })}><Eye size={13} /></button>
                    : <button className="btn-ghost btn-sm" title="Hide" onClick={() => mod.mutate({ c, action: 'hide' })}><EyeOff size={13} /></button>}
                </div>
              )}
              {c.owner && <button className="btn-ghost btn-sm text-bad" title="Delete your comment" onClick={() => confirm('Delete your comment on TikTok?') && mod.mutate({ c, action: 'delete' })}><Trash2 size={13} /></button>}
            </div>
          ))}
        </div>
      )}
      {replyTo && (
        <Modal open onClose={() => setReplyTo(null)} title={`Reply to ${replyTo.username ? '@' + replyTo.username : 'comment'}`} footer={<><button className="btn-outline" onClick={() => setReplyTo(null)}>Close</button><button className="btn-accent" disabled={!text.trim() || send.isPending} onClick={() => send.mutate()}>{send.isPending ? <Spinner /> : 'Post reply'}</button></>}>
          <div className="text-sm text-muted mb-2">{replyTo.text}</div>
          <textarea className="input" rows={3} maxLength={1200} value={text} onChange={(e) => setText(e.target.value)} placeholder="Your public reply" />
        </Modal>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- auto-replies

function AutoRepliesTab({ accs }: { accs: Accs }) {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['tt-autos'], queryFn: () => api.get<any[]>('/tiktok/automations') });
  const [edit, setEdit] = useState<any | null>(null);
  const inv = () => qc.invalidateQueries({ queryKey: ['tt-autos'] });
  const toggle = useMutation({ mutationFn: (a: any) => api.patch(`/tiktok/automations/${a.id}`, { active: !a.active }), onSuccess: inv, onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/tiktok/automations/${id}`), onSuccess: () => { inv(); toast.ok('Deleted'); }, onError: (e: Error) => toast.error(e.message) });
  return (
    <div className="space-y-4">
      <div className="rounded-lg bg-slate-50 text-sm p-3">
        When a new comment on your TikTok post matches, igauto replies to it in public, picking one of your replies at random. TikTok has no API to send DMs to commenters, so this is the TikTok version of comment automation.
      </div>
      <div className="card">
        <div className="p-4 flex items-center border-b border-line">
          <div className="font-medium flex-1">Comment auto-replies</div>
          <button className="btn-accent btn-sm" onClick={() => setEdit({})}><Plus size={13} /> New auto-reply</button>
        </div>
        {list.isLoading ? <Loading /> : !list.data?.length ? <div className="p-6 text-sm text-muted">No auto-replies yet.</div> : (
          <div className="divide-y divide-line">
            {list.data.map((a) => (
              <div key={a.id} className="p-4 flex items-center gap-3">
                <Toggle checked={a.active} onChange={() => toggle.mutate(a)} />
                <div className="flex-1 min-w-0">
                  <div className="font-medium">{a.name}</div>
                  <div className="text-xs text-muted">
                    {a.match_type === 'any' ? 'Any comment' : `${a.match_type === 'exact' ? 'Exactly' : 'Contains'}: ${a.keywords.join(', ')}`}
                    {' · '}{a.account_username ? `@${a.account_username}` : 'all accounts'}{a.video_ids.length ? ` · ${a.video_ids.length} post(s)` : ' · every post'}
                    {' · '}{a.replies.length} repl{a.replies.length === 1 ? 'y' : 'ies'} · fired {a.fired_count}×{a.last_fired_at ? `, last ${timeAgo(a.last_fired_at)}` : ''}
                  </div>
                </div>
                <button className="btn-ghost btn-sm" onClick={() => setEdit(a)}><Pencil size={13} /></button>
                <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete "${a.name}"?`) && del.mutate(a.id)}><Trash2 size={13} /></button>
              </div>
            ))}
          </div>
        )}
      </div>
      {edit && <AutoReplyEditor initial={edit} accs={accs} onClose={() => setEdit(null)} />}
    </div>
  );
}

function AutoReplyEditor({ initial, accs, onClose }: { initial: any; accs: Accs; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(initial.name ?? '');
  const [accountId, setAccountId] = useState<string>(initial.account_id ?? '');
  const [matchType, setMatchType] = useState(initial.match_type ?? 'contains');
  const [keywords, setKeywords] = useState<string[]>(initial.keywords ?? []);
  const [videoIds, setVideoIds] = useState<string[]>(initial.video_ids ?? []);
  const [replies, setReplies] = useState<string[]>(initial.replies?.length ? initial.replies : ['', '', '']);
  const [like, setLike] = useState<boolean>(initial.like_comment ?? true);
  const [hide, setHide] = useState<boolean>(initial.hide_comment ?? false);
  const [once, setOnce] = useState<boolean>(initial.once_per_user ?? true);
  const save = useMutation({
    mutationFn: () => {
      const body = { name, account_id: accountId || null, match_type: matchType, keywords, video_ids: videoIds, replies: replies.map((r) => r.trim()).filter(Boolean), like_comment: like, hide_comment: hide, once_per_user: once };
      return initial.id ? api.patch(`/tiktok/automations/${initial.id}`, body) : api.post('/tiktok/automations', body);
    },
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ['tt-autos'] }); toast.ok(r?.note ?? 'Saved'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open wide onClose={onClose} title={initial.id ? 'Edit auto-reply' : 'New auto-reply'} footer={<><button className="btn-outline" onClick={onClose}>Close</button><button className="btn-accent" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>{save.isPending ? <Spinner /> : 'Save'}</button></>}>
      <div className="grid md:grid-cols-2 gap-4">
        <div className="space-y-3">
          <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Comment PLAN" /></Field>
          <Field label="Account">
            <select className="input" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">All TikTok accounts</option>
              {accs.accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
            </select>
          </Field>
          <Field label="When a comment">
            <select className="input" value={matchType} onChange={(e) => setMatchType(e.target.value)}>
              <option value="contains">contains a keyword</option><option value="exact">is exactly a keyword</option><option value="any">is any comment</option>
            </select>
          </Field>
          {matchType !== 'any' && <Field label="Keywords" hint="Not case sensitive. Short words match as whole words."><TagInput value={keywords} onChange={setKeywords} placeholder="plan, link, price" /></Field>}
          <Field label="Only on these posts (optional)" hint="TikTok post ids (the number at the end of the post link). Empty = every post."><TagInput value={videoIds} onChange={(v) => setVideoIds(v.map((x) => x.replace(/.*\/(\d+)(\?.*)?$/, '$1')))} placeholder="7312345678901234567" /></Field>
        </div>
        <div className="space-y-3">
          <Field label="Replies" hint="igauto picks one at random. Use a few different ones: TikTok may hide identical replies as spam. {name} and {username} are filled in.">
            <div className="space-y-2">
              {replies.map((r, i) => (
                <textarea key={i} className="input text-sm" rows={2} maxLength={1200} value={r} onChange={(e) => setReplies(replies.map((x, j) => (j === i ? e.target.value : x)))} placeholder={i === 0 ? 'Hey {name}! The link is in my bio 🙌' : 'Another way to say it'} />
              ))}
              {replies.length < 10 && <button className="btn-ghost btn-sm" onClick={() => setReplies([...replies, ''])}><Plus size={12} /> Add a reply</button>}
            </div>
          </Field>
          <Toggle checked={like} onChange={setLike} label="Also like the comment" />
          <Toggle checked={hide} onChange={setHide} label="Hide the comment after replying" />
          <Toggle checked={once} onChange={setOnce} label="Reply to each person only once" />
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- accounts & setup

function AccountsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { isOwner, isClient } = useWorkspace();
  const app = useQuery({ queryKey: ['tt-app'], queryFn: () => api.get('/settings/tiktok-app') });
  const accounts = useQuery({ queryKey: ['tt-accounts'], queryFn: () => api.get<TTAccount[]>('/tiktok/accounts') });
  const ws = encodeURIComponent(currentWorkspaceId());
  const inv = () => qc.invalidateQueries({ queryKey: ['tt-accounts'] });
  const sync = useMutation({ mutationFn: (id: string) => api.post(`/tiktok/accounts/${id}/sync`), onSuccess: () => { inv(); toast.ok('Account updated'); }, onError: (e: Error) => toast.error(e.message) });
  const patch = useMutation({ mutationFn: ({ id, body }: { id: string; body: any }) => api.patch(`/tiktok/accounts/${id}`, body), onSuccess: inv, onError: (e: Error) => toast.error(e.message) });
  const remove = useMutation({ mutationFn: (id: string) => api.del(`/tiktok/accounts/${id}`), onSuccess: () => { inv(); toast.ok('Disconnected'); }, onError: (e: Error) => toast.error(e.message) });
  if (app.isLoading || accounts.isLoading) return <Loading />;
  const ready = !!app.data?.configured && !!app.data?.has_auth_url;
  return (
    <div className="grid lg:grid-cols-5 gap-5">
      <div className="lg:col-span-3 space-y-4">
        <div className="card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div>
              <div className="font-semibold">Connected TikTok accounts</div>
              <p className="text-xs text-muted">Each account belongs to this workspace. Turn on Analytics in the TikTok app to get insights.</p>
            </div>
            {ready && <a className="btn-accent" href={`/oauth/tiktok/start?workspace=${ws}`}><Music2 size={14} /> Connect TikTok</a>}
          </div>
          {!ready && <div className="rounded-lg bg-amber-50 text-warn text-sm p-3">{isClient ? 'TikTok is not set up yet. Ask your agency to add the TikTok app.' : 'Add your TikTok app first (right side), then connect your account here.'}</div>}
          {!accounts.data?.length ? (ready && <div className="text-sm text-muted py-4">No TikTok account yet.</div>) : (
            <div className="divide-y divide-line">
              {accounts.data.map((a) => (
                <div key={a.id} className="py-3">
                  <div className="flex items-center gap-3">
                    <Avatar src={a.profile_image} name={a.username} size={40} />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium flex items-center gap-2 flex-wrap">
                        {a.display_name || a.username} <span className="text-muted font-normal">@{a.username}</span>
                        <Badge tone={statusTone(a.status)}>{a.status.replace('_', ' ')}</Badge>
                        {a.is_business_account != null && <span className="text-xs text-muted">{a.is_business_account ? 'Business' : 'Personal'}{a.has_advanced_access ? ' · Advanced access' : ''}</span>}
                      </div>
                      <div className="text-xs text-muted">{num(a.followers_count)} followers · {num(a.total_likes)} likes · {num(a.videos_count)} posts · updated {timeAgo(a.last_synced_at)}</div>
                      {a.status_message && <div className="text-xs text-bad mt-0.5">{a.status_message}</div>}
                      {a.missing_scopes.length > 0 && <div className="text-xs text-warn mt-0.5">Missing permissions: {a.missing_scopes.join(', ')}. Add them to the app's scopes and reconnect.</div>}
                    </div>
                    {a.profile_url && <a className="btn-ghost btn-sm" href={a.profile_url} target="_blank" rel="noreferrer"><ExternalLink size={13} /></a>}
                    <button className="btn-ghost btn-sm" onClick={() => sync.mutate(a.id)} disabled={sync.isPending} title="Refresh"><RefreshCw size={13} /></button>
                    <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Disconnect @${a.username}? Its scheduled posts, comments and stats in igauto are removed (nothing is deleted on TikTok).`) && remove.mutate(a.id)} title="Disconnect"><Trash2 size={13} /></button>
                  </div>
                  <div className="ml-[52px] mt-2 flex flex-wrap gap-4">
                    <Toggle checked={a.automation_enabled} onChange={(v) => patch.mutate({ id: a.id, body: { automation_enabled: v } })} label="Comment auto-replies on" />
                    <Toggle checked={a.post_tracking} onChange={(v) => patch.mutate({ id: a.id, body: { post_tracking: v } })} label="Save views over time" />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <SetupGuide data={app.data} />
      </div>
      <div className="lg:col-span-2 space-y-4">
        {!isClient && <TikTokAppCard canEdit={isOwner} />}
      </div>
    </div>
  );
}

function SetupGuide({ data }: { data: any }) {
  return (
    <div className="card p-5 text-sm space-y-2">
      <div className="font-semibold">How to set up TikTok</div>
      <ol className="list-decimal pl-5 space-y-1.5">
        <li>On <a className="underline" href="https://business-api.tiktok.com/portal" target="_blank" rel="noreferrer">business-api.tiktok.com</a>, sign up for TikTok For Business and register as a developer.</li>
        <li>Create a developer app with the <strong>TikTok Accounts</strong> scope, and fill in TikTok's Accounts API access form. Pick these permissions: {data?.scopes?.join(', ')}.</li>
        <li>Set the redirect URL to <span className="font-mono text-xs">{data?.redirect_uri}</span>. Privacy policy: <span className="font-mono text-xs">{data?.privacy_url}</span>, terms: <span className="font-mono text-xs">{data?.terms_url}</span>.</li>
        <li>After TikTok approves the app, paste the App ID, Secret and the "TikTok account holder authorization URL" on the right, then press <strong>Verify media address</strong> and <strong>Turn on webhooks</strong>.</li>
        <li>In the TikTok app, switch to a Business account and turn on Analytics (stats start from that day), then press Connect TikTok.</li>
      </ol>
      <p className="text-xs text-muted">TikTok's API does not allow DMs for this kind of app, and it can't read other people's pages, so TikTok competitors are tracked through Apify on the Competitors page.</p>
    </div>
  );
}

export function TikTokAppCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['tt-app'], queryFn: () => api.get('/settings/tiktok-app') });
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  useEffect(() => {
    if (data?.app_id) setAppId(data.app_id);
    if (data?.auth_url) setAuthUrl(data.auth_url);
  }, [data]);
  const inv = () => qc.invalidateQueries({ queryKey: ['tt-app'] });
  const save = useMutation({
    mutationFn: () => api.put('/settings/tiktok-app', { app_id: appId.trim(), secret: secret.trim() || undefined, auth_url: authUrl.trim() }),
    onSuccess: () => { setSecret(''); inv(); toast.ok('TikTok app saved'); },
    onError: (e: Error) => toast.error(e.message),
  });
  const verify = useMutation({ mutationFn: () => api.post('/settings/tiktok-app/verify-media'), onSuccess: (r: any) => { inv(); r.status === 'verified' ? toast.ok('Media address verified with TikTok') : toast.error(r.message ?? 'Not verified yet'); }, onError: (e: Error) => toast.error(e.message) });
  const hooks = useMutation({ mutationFn: () => api.post('/settings/tiktok-app/webhooks'), onSuccess: () => { inv(); toast.ok('TikTok webhooks turned on'); }, onError: (e: Error) => toast.error(e.message) });
  if (isLoading) return <Loading />;
  const mp = data?.media_property;
  return (
    <div className="space-y-4">
      <form className="card p-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        <div className="font-semibold mb-1 flex items-center gap-2">TikTok app {data?.configured ? <Badge tone="green">saved</Badge> : <Badge tone="amber">not set</Badge>}</div>
        <p className="text-xs text-muted mb-3">From My Apps &gt; App Detail &gt; Basic Information on business-api.tiktok.com. Stored encrypted.</p>
        <Field label="App ID"><input className="input font-mono" value={appId} onChange={(e) => setAppId(e.target.value)} required disabled={!canEdit} /></Field>
        <Field label="Secret" hint={data?.configured ? 'Saved. Leave empty to keep it.' : 'It is never shown again.'}>
          <input className="input font-mono" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={data?.configured ? '••••••••••••' : ''} required={!data?.configured} disabled={!canEdit} />
        </Field>
        <Field label="TikTok account holder authorization URL" hint="Copy it from the same page. It must send people back to the redirect URL below.">
          <input className="input font-mono text-xs" value={authUrl} onChange={(e) => setAuthUrl(e.target.value)} placeholder="https://www.tiktok.com/v2/auth/authorize?..." disabled={!canEdit} />
        </Field>
        <Field label="Redirect URL (paste into your TikTok app)"><CopyField value={data?.redirect_uri ?? ''} /></Field>
        {canEdit && <button className="btn-primary" disabled={save.isPending}>{save.isPending ? <Spinner /> : 'Save'}</button>}
      </form>
      {data?.configured && (
        <div className="card p-5 space-y-3 text-sm">
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} /> <span className="font-semibold flex-1">Media address</span>
            {mp?.status === 'verified' ? <Badge tone="green">verified</Badge> : mp ? <Badge tone="amber">{mp.status}</Badge> : <Badge tone="gray">not verified</Badge>}
          </div>
          <p className="text-xs text-muted">TikTok downloads your videos and photos from <span className="font-mono">{data.media_prefix}</span> and only accepts a verified address. igauto does the verification for you.</p>
          {mp?.message && <div className="text-xs text-bad">{mp.message}</div>}
          {canEdit && <button className="btn-outline btn-sm" onClick={() => verify.mutate()} disabled={verify.isPending}>{verify.isPending ? <Spinner /> : 'Verify media address'}</button>}
          <div className="flex items-center gap-2 pt-2 border-t border-line">
            <Webhook size={16} /> <span className="font-semibold flex-1">Webhooks</span>
            {data.webhooks?.COMMENT && data.webhooks?.VIDEO ? <Badge tone="green">on</Badge> : <Badge tone="gray">off</Badge>}
          </div>
          <p className="text-xs text-muted">TikTok tells igauto about new comments (for auto-replies) and finished posts. Without them igauto checks every 10 minutes.</p>
          <CopyField value={data.webhook_url} />
          {canEdit && <button className="btn-outline btn-sm" onClick={() => hooks.mutate()} disabled={hooks.isPending}>{hooks.isPending ? <Spinner /> : 'Turn on webhooks'}</button>}
        </div>
      )}
    </div>
  );
}
