import { FormEvent, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, Trash2, XCircle, RotateCcw, ExternalLink, SquarePlay, MessageSquare, EyeOff, Reply, Pencil, CheckCircle2, Hourglass, Ban, Gauge } from 'lucide-react';
import { api, currentWorkspaceId, fmtDate, qs, timeAgo } from '../lib/api';
import { useWorkspace } from '../lib/workspace';
import { Avatar, Badge, CopyField, Empty, Field, Loading, Modal, PageHeader, Spinner, Tabs, TagInput, Toggle, statusTone, useToast } from '../components/ui';
import { UploadButton } from '../components/MessageEditor';

export interface YTChannel {
  id: string;
  channel_id: string;
  title: string;
  handle: string | null;
  thumbnail_url: string | null;
  subscriber_count: string | null;
  hidden_subscriber_count: boolean | null;
  view_count: string | null;
  video_count: number | null;
  status: string;
  status_message: string | null;
  missing_scopes: string[];
  post_tracking: boolean;
  automation_enabled: boolean;
  channel_url: string;
  studio_url: string;
  last_synced_at: string | null;
}

const CH_KEY = 'igauto.youtubeChannel';

function useChannels() {
  const q = useQuery({ queryKey: ['yt-channels'], queryFn: () => api.get<YTChannel[]>('/youtube/channels') });
  const [chosen, setChosen] = useState<string>(() => localStorage.getItem(CH_KEY) ?? '');
  const list = q.data ?? [];
  const channelId = list.some((a) => a.id === chosen) ? chosen : list[0]?.id ?? '';
  const choose = (id: string) => {
    setChosen(id);
    localStorage.setItem(CH_KEY, id);
  };
  return { channels: list, isLoading: q.isLoading, channelId, channel: list.find((a) => a.id === channelId), choose };
}
type Chs = ReturnType<typeof useChannels>;

function Picker({ chs }: { chs: Chs }) {
  if (chs.channels.length <= 1) return null;
  return (
    <select className="input w-auto" value={chs.channelId} onChange={(e) => chs.choose(e.target.value)} aria-label="YouTube channel">
      {chs.channels.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
    </select>
  );
}

const TABS = [
  { id: 'posts', label: 'Videos' },
  { id: 'analytics', label: 'Analytics' },
  { id: 'comments', label: 'Comments' },
  { id: 'auto', label: 'Auto-replies' },
  { id: 'channels', label: 'Channels & setup' },
];

const num = (v: unknown) => (v === null || v === undefined ? '—' : Number(v).toLocaleString());
const pct = (v: unknown) => (v === null || v === undefined ? '—' : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`);
const secs = (v: unknown) => {
  if (v === null || v === undefined) return '—';
  const s = Math.round(Number(v));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s} s`;
};
const noChannel = <Empty icon={<SquarePlay />} title="No YouTube channel yet">Connect one on the Channels &amp; setup tab.</Empty>;

export function YouTubePage() {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const qc = useQueryClient();
  const chs = useChannels();
  const tab = TABS.some((t) => t.id === params.get('tab')) ? params.get('tab')! : chs.channels.length || chs.isLoading ? 'posts' : 'channels';
  const [composer, setComposer] = useState<any | null>(null);

  useEffect(() => {
    const e = params.get('error');
    const c = params.get('connected');
    if (e) toast.error(e);
    if (c) {
      toast.ok(`YouTube channel "${c}" connected`);
      qc.invalidateQueries({ queryKey: ['yt-channels'] });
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
        title="YouTube"
        subtitle="Upload and schedule videos and Shorts, see analytics, answer and moderate comments, and set up comment auto-replies. YouTube competitors are on the Competitors page."
        actions={
          <button className="btn-accent" onClick={() => setComposer({})} disabled={!chs.channels.length}>
            <Plus size={15} /> New YouTube video
          </button>
        }
      />
      <Tabs tabs={TABS} value={tab} onChange={(id) => setParams({ tab: id })} />
      {tab === 'posts' && <PostsTab chs={chs} onOpen={setComposer} />}
      {tab === 'analytics' && <AnalyticsTab chs={chs} />}
      {tab === 'comments' && <CommentsTab chs={chs} />}
      {tab === 'auto' && <AutoRepliesTab chs={chs} />}
      {tab === 'channels' && <ChannelsTab />}
      {composer && <Composer seed={composer} chs={chs} onClose={() => setComposer(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- posts

const STATUS_LABEL: Record<string, string> = { scheduled: 'waiting to upload', uploading: 'uploading', waiting: 'scheduled on YouTube', published: 'published', failed: 'failed', cancelled: 'cancelled' };

function PostsTab({ chs, onOpen }: { chs: Chs; onOpen: (seed: any) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const posts = useQuery({
    queryKey: ['yt-posts', chs.channelId, status],
    queryFn: () => api.get<any[]>(`/youtube/posts${qs({ channel_id: chs.channelId, status })}`),
    enabled: !!chs.channelId,
    refetchInterval: (q) => ((q.state.data ?? []).some((p: any) => ['scheduled', 'uploading'].includes(p.status)) ? 4000 : false),
  });
  const act = useMutation({
    mutationFn: ({ id, what }: { id: string; what: 'cancel' | 'retry' | 'delete' | 'delete_yt' }) =>
      what === 'delete' ? api.del(`/youtube/posts/${id}`) : what === 'delete_yt' ? api.del(`/youtube/posts/${id}?from_youtube=true`) : api.post(`/youtube/posts/${id}/${what}`),
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ['yt-posts'] }); toast.ok(r?.note ?? 'Done'); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (chs.isLoading) return <Loading />;
  if (!chs.channels.length) return noChannel;
  return (
    <div className="card">
      <div className="p-4 flex flex-wrap items-center gap-2 border-b border-line">
        <Picker chs={chs} />
        <select className="input w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All videos</option>
          {Object.keys(STATUS_LABEL).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
        <QuotaChip />
      </div>
      {posts.isLoading ? <Loading /> : !posts.data?.length ? (
        <div className="p-6 text-sm text-muted">No YouTube videos from igauto yet. Press "New YouTube video".</div>
      ) : (
        <div className="divide-y divide-line">
          {posts.data.map((p) => {
            const up = p.status === 'uploading' && p.upload_total ? Math.round((Number(p.upload_bytes ?? 0) / Number(p.upload_total)) * 100) : null;
            return (
              <div key={p.id} className="p-4 flex gap-3">
                <div className="w-24 h-14 rounded-md bg-slate-100 overflow-hidden shrink-0 flex items-center justify-center text-muted">
                  {p.video_id ? <img src={`https://i.ytimg.com/vi/${p.video_id}/mqdefault.jpg`} alt="" className="w-full h-full object-cover" /> : <SquarePlay size={18} />}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <Badge tone={statusTone(p.status === 'waiting' ? 'scheduled' : p.status === 'uploading' ? 'publishing' : p.status)}>{STATUS_LABEL[p.status] ?? p.status}{up != null ? ` ${up}%` : ''}</Badge>
                    <span className="font-medium truncate">{p.title}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted mt-0.5">
                    <span>{p.channel_title} · {p.status === 'waiting' ? `goes public ${fmtDate(p.scheduled_at)}` : fmtDate(p.published_at ?? p.scheduled_at)}</span>
                    {p.status === 'published' && <span>· {p.privacy}</span>}
                    {p.format === 'short' && <Badge tone="purple">Short</Badge>}
                    {p.is_ai_generated && <Badge tone="purple">altered/synthetic</Badge>}
                    {p.paid_promotion && <Badge tone="amber">paid promotion</Badge>}
                    {p.made_for_kids && <Badge tone="blue">made for kids</Badge>}
                    {p.source === 'mcp' && <Badge tone="blue">agent</Badge>}
                    {p.thumbnail_status === 'failed' && <span className="text-bad">thumbnail failed: {p.thumbnail_error}</span>}
                    {p.thumbnail_status === 'set' && <Badge tone="green">thumbnail</Badge>}
                    {p.playlist_status === 'failed' && <span className="text-bad">playlist failed: {p.playlist_error}</span>}
                    {p.youtube_status?.uploadStatus === 'uploaded' && <Badge tone="amber">YouTube processing</Badge>}
                  </div>
                  {p.error && <div className={`text-xs mt-1 ${p.status === 'failed' ? 'text-bad' : 'text-warn'}`}>{p.error}</div>}
                  {p.first_comment && (
                    <div className="text-xs text-muted mt-1">
                      First comment: <span className="text-ink">{p.first_comment}</span>{' '}
                      {p.first_comment_status === 'posted' ? <Badge tone="green">posted</Badge> : p.first_comment_status === 'failed' ? <span className="text-bad">failed: {p.first_comment_error}</span> : p.first_comment_status === 'pending' ? <Badge tone="blue">when live</Badge> : null}
                    </div>
                  )}
                </div>
                <div className="flex items-start gap-1">
                  {p.video_url && <a className="btn-ghost btn-sm" href={p.video_url} target="_blank" rel="noreferrer" title="Open on YouTube"><ExternalLink size={13} /></a>}
                  {['scheduled', 'waiting', 'published'].includes(p.status) && <button className="btn-ghost btn-sm" onClick={() => onOpen({ post: p })} title="Edit"><Pencil size={13} /></button>}
                  {['scheduled', 'waiting'].includes(p.status) && <button className="btn-ghost btn-sm" onClick={() => confirm(p.status === 'waiting' ? 'Cancel the schedule? The video stays on your channel as private.' : 'Cancel this upload?') && act.mutate({ id: p.id, what: 'cancel' })} title="Cancel"><XCircle size={13} /></button>}
                  {(p.status === 'failed' || (p.status === 'cancelled' && !p.video_id)) && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, what: 'retry' })} title="Try again"><RotateCcw size={13} /></button>}
                  {p.status !== 'uploading' && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Remove this post from igauto? A video already on YouTube stays there.') && act.mutate({ id: p.id, what: 'delete' })} title="Remove from igauto"><Trash2 size={13} /></button>}
                  {p.video_id && p.status !== 'uploading' && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete "${p.title}" from YouTube for good? Its views and comments are lost. This can not be undone.`) && act.mutate({ id: p.id, what: 'delete_yt' })} title="Delete from YouTube"><Ban size={13} /></button>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function QuotaChip() {
  const q = useQuery({ queryKey: ['yt-quota'], queryFn: () => api.get('/youtube/quota'), refetchInterval: 60_000 });
  if (!q.data) return null;
  const d = q.data;
  return (
    <span className="text-xs text-muted inline-flex items-center gap-1 ml-auto" title={d.note}>
      <Gauge size={12} /> Today: {num(d.shared_units_used)} / {num(d.shared_units_limit)} units · {d.uploads_used} / {d.uploads_limit} uploads
    </span>
  );
}

function localInput(d: Date) {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  return z.toISOString().slice(0, 16);
}

function Composer({ seed, chs, onClose }: { seed: any; chs: Chs; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const editing = seed.post;
  const live = editing?.status === 'published';
  const [channelId, setChannelId] = useState<string>(editing?.channel_id ?? chs.channelId);
  const [format, setFormat] = useState<'auto' | 'short' | 'video'>(editing?.format ?? 'auto');
  const [media, setMedia] = useState<string>(editing?.media_urls?.[0] ?? '');
  const [thumb, setThumb] = useState<string>(editing?.thumbnail_url ?? '');
  const [title, setTitle] = useState<string>(editing?.title ?? '');
  const [description, setDescription] = useState<string>(editing?.description ?? '');
  const [tags, setTags] = useState<string[]>(editing?.tags ?? []);
  const [category, setCategory] = useState<string>(editing?.category_id ?? '22');
  const [kids, setKids] = useState<'' | 'yes' | 'no'>(editing ? (editing.made_for_kids ? 'yes' : 'no') : '');
  const [ai, setAi] = useState<boolean>(editing?.is_ai_generated ?? false);
  const [paid, setPaid] = useState<boolean>(editing?.paid_promotion ?? false);
  const [privacy, setPrivacy] = useState<string>(editing?.privacy ?? 'public');
  const [notify, setNotify] = useState<boolean>(editing?.notify_subscribers ?? true);
  const [playlist, setPlaylist] = useState<string>(editing?.playlist_id ?? '');
  const [when, setWhen] = useState<'now' | 'later'>(editing && editing.status !== 'published' ? 'later' : 'now');
  const [at, setAt] = useState<string>(localInput(editing ? new Date(editing.scheduled_at) : new Date(Date.now() + 24 * 3600_000)));
  const [firstComment, setFirstComment] = useState<string>(editing?.first_comment ?? '');
  const [url, setUrl] = useState('');
  const [thumbUrl, setThumbUrl] = useState('');
  const ch = chs.channels.find((a) => a.id === channelId);
  const cats = useQuery({ queryKey: ['yt-categories'], queryFn: () => api.get<any[]>('/youtube/categories') });
  const pls = useQuery({ queryKey: ['yt-playlists', channelId], queryFn: () => api.get<any[]>(`/youtube/channels/${channelId}/playlists`), enabled: !!channelId && !editing, staleTime: 5 * 60_000 });
  const tagChars = tags.reduce((n, t) => n + t.length + (/\s/.test(t) ? 2 : 0), 0) + Math.max(0, tags.length - 1);

  const save = useMutation({
    mutationFn: () => {
      const body: any = {
        title: title.trim(),
        description,
        tags,
        category_id: category,
        made_for_kids: kids === 'yes',
        is_ai_generated: ai,
        paid_promotion: paid,
        first_comment: firstComment.trim() || (editing ? '' : undefined),
      };
      if (!live) {
        body.scheduled_at = when === 'later' ? new Date(at).toISOString() : undefined;
        if (when === 'now') body.privacy = privacy;
        body.notify_subscribers = notify;
      }
      if (editing) return api.patch(`/youtube/posts/${editing.id}`, body);
      return api.post('/youtube/posts', { ...body, channel_id: channelId, format, media_urls: [media], thumbnail: thumb || undefined, playlist_id: playlist || undefined });
    },
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['yt-posts'] });
      toast.ok(editing ? 'Saved' : when === 'now' ? 'Uploading to YouTube. It shows on the channel when the upload and processing finish.' : 'Scheduled. igauto uploads it now as private; YouTube makes it public at the time you chose.');
      for (const n of (r?.notes ?? []).filter((n: string) => /Shorts|landscape/.test(n))) toast.error(n);
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const problems = [
    !title.trim() && 'Add a title.',
    !editing && !media && 'Add the video.',
    !kids && 'Say whether the video is made for kids (YouTube asks this for every video).',
    tagChars > 500 && 'Tags are over 500 characters.',
    /[<>]/.test(title + description) && 'YouTube does not allow < or > in the title or description.',
    !editing && when === 'now' && privacy === 'private' && firstComment.trim() && 'A private video can not get a public first comment.',
  ].filter(Boolean) as string[];

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={editing ? 'Edit YouTube video' : 'New YouTube video'}
      footer={
        <>
          <button className="btn-outline" onClick={onClose}>Close</button>
          <button className="btn-accent" disabled={!!problems.length || save.isPending} title={problems[0] ?? ''} onClick={() => save.mutate()}>
            {save.isPending ? <Spinner /> : editing ? 'Save' : when === 'now' ? 'Upload now' : 'Schedule'}
          </button>
        </>
      }
    >
      <div className="grid md:grid-cols-2 gap-5">
        <div className="space-y-3">
          {!editing && (
            <Field label="Channel">
              <select className="input" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
                {chs.channels.map((a) => <option key={a.id} value={a.id}>{a.title}{a.handle ? ` (@${a.handle})` : ''}</option>)}
              </select>
            </Field>
          )}
          {ch && <div className="text-xs text-muted">Posting to <strong className="text-ink">{ch.title}</strong>{ch.handle ? ` (@${ch.handle})` : ''}</div>}
          {!editing && (
            <Field label="Video" hint="MP4, MOV or WebM. Vertical or square videos up to 3 minutes become Shorts automatically. Bigger files: use a Google Drive or Dropbox link (the Upload button takes small files).">
              {media ? (
                <div className="flex items-center gap-2 text-xs"><span className="truncate flex-1 font-mono">{media}</span><button className="btn-ghost btn-sm" onClick={() => setMedia('')}><XCircle size={12} /></button></div>
              ) : (
                <div className="flex gap-2">
                  <input className="input text-xs" placeholder="Google Drive / Dropbox / video link" value={url} onChange={(e) => setUrl(e.target.value)} />
                  <button className="btn-outline btn-sm" disabled={!url.trim()} onClick={() => { setMedia(url.trim()); setUrl(''); }}>Add</button>
                  <UploadButton accept="video/mp4,video/quicktime,video/webm" onUploaded={(u) => setMedia(u)} />
                </div>
              )}
            </Field>
          )}
          {!editing && (
            <Field label="Format">
              <div className="flex gap-3 text-sm">
                {(['auto', 'short', 'video'] as const).map((f) => <label key={f} className="flex items-center gap-1.5"><input type="radio" checked={format === f} onChange={() => setFormat(f)} /> {f === 'auto' ? 'Let YouTube decide' : f === 'short' ? 'Short' : 'Regular video'}</label>)}
              </div>
            </Field>
          )}
          <Field label="Title" hint={`${title.length} / 100`}><input className="input" maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="Description" hint={`${description.length} / 5000`}><textarea className="input" rows={5} maxLength={5000} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
          <Field label="Tags" hint={`${tagChars} / 500 characters`}><TagInput value={tags} onChange={setTags} placeholder="budgeting, couples money" /></Field>
          <Field label="First comment (optional)" hint="Posted by your channel when the video goes live. YouTube's API can't pin it; pin it in YouTube Studio.">
            <textarea className="input" rows={2} maxLength={10000} value={firstComment} onChange={(e) => setFirstComment(e.target.value)} />
          </Field>
        </div>
        <div className="space-y-3">
          <Field label="Audience (required)" hint="Is this video made for kids? Made-for-kids videos have comments and some features turned off.">
            <div className="flex gap-3 text-sm">
              <label className="flex items-center gap-1.5"><input type="radio" checked={kids === 'no'} onChange={() => setKids('no')} /> No, it's not made for kids</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={kids === 'yes'} onChange={() => setKids('yes')} /> Yes, it's made for kids</label>
            </div>
          </Field>
          <Toggle checked={ai} onChange={setAi} label="Altered or synthetic content (made or changed with AI and looks real)" />
          <Toggle checked={paid} onChange={setPaid} label="Paid promotion (product placement, sponsorship or endorsement)" />
          <Field label="Category">
            <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
              {(cats.data ?? [{ id: '22', title: 'People & Blogs' }]).map((c: any) => <option key={c.id} value={c.id}>{c.title}</option>)}
            </select>
          </Field>
          {!editing && (
            <Field label="Thumbnail (optional)" hint="JPG or PNG, 1280x720 is best. Custom thumbnails need a verified channel.">
              {thumb ? (
                <div className="flex items-center gap-2 text-xs"><span className="truncate flex-1 font-mono">{thumb}</span><button className="btn-ghost btn-sm" onClick={() => setThumb('')}><XCircle size={12} /></button></div>
              ) : (
                <div className="flex gap-2">
                  <input className="input text-xs" placeholder="Image link" value={thumbUrl} onChange={(e) => setThumbUrl(e.target.value)} />
                  <button className="btn-outline btn-sm" disabled={!thumbUrl.trim()} onClick={() => { setThumb(thumbUrl.trim()); setThumbUrl(''); }}>Add</button>
                  <UploadButton accept="image/jpeg,image/png" onUploaded={(u) => setThumb(u)} />
                </div>
              )}
            </Field>
          )}
          {!editing && (
            <Field label="Playlist (optional)">
              <select className="input" value={playlist} onChange={(e) => setPlaylist(e.target.value)}>
                <option value="">None</option>
                {(pls.data ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.title}</option>)}
              </select>
            </Field>
          )}
          {!live && (
            <Field label="When">
              <div className="flex gap-3 text-sm mb-2">
                {(!editing || editing.status === 'scheduled') && <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Now</label>}
                <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Schedule</label>
              </div>
              {when === 'later' ? (
                <>
                  <input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
                  <div className="text-xs text-muted mt-1">igauto uploads the video now as private and YouTube makes it <strong>public</strong> at this time, like scheduling in YouTube Studio.</div>
                </>
              ) : (
                <select className="input" value={privacy} onChange={(e) => setPrivacy(e.target.value)} aria-label="Visibility">
                  <option value="public">Public</option><option value="unlisted">Unlisted (only people with the link)</option><option value="private">Private (only you)</option>
                </select>
              )}
            </Field>
          )}
          {!live && <Toggle checked={notify} onChange={setNotify} label="Notify subscribers" />}
          {problems.length > 0 && <div className="text-xs text-warn">{problems[0]}</div>}
          <p className="text-xs text-muted">By uploading you confirm the video follows YouTube's Terms of Service and Community Guidelines. An upload uses 1 of the 100 uploads your Google project has per day.</p>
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

function Bars({ rows, k, label = (r: any) => r.date }: { rows: any[]; k: string; label?: (r: any) => string }) {
  const max = Math.max(1, ...rows.map((r) => Number(r[k]) || 0));
  return (
    <div className="flex items-end gap-[2px] h-28">
      {rows.map((r, i) => (
        <div key={i} className="flex-1 bg-accent/70 rounded-t" style={{ height: `${((Number(r[k]) || 0) / max) * 100}%` }} title={`${label(r)}: ${num(r[k])}`} />
      ))}
    </div>
  );
}

const TYPE_LABEL: Record<string, string> = { SHORTS: 'Shorts', VIDEO_ON_DEMAND: 'Videos', LIVE_STREAM: 'Live', STORY: 'Stories', UNSPECIFIED: 'Other' };
const SOURCE_LABEL: Record<string, string> = {
  SHORTS: 'Shorts feed', YT_SEARCH: 'YouTube search', SUBSCRIBER: 'Subscribers / home', RELATED_VIDEO: 'Suggested videos', BROWSE: 'Browse features',
  EXT_URL: 'External', NO_LINK_OTHER: 'Direct / unknown', PLAYLIST: 'Playlists', YT_CHANNEL: 'Channel pages', NOTIFICATION: 'Notifications',
  YT_OTHER_PAGE: 'Other YouTube', END_SCREEN: 'End screens', ANNOTATION: 'Cards', HASHTAGS: 'Hashtag pages', SOUND_PAGE: 'Sound pages', SHORTS_CONTENT_LINKS: 'Links in Shorts',
};

function Share({ rows, label, value }: { rows: any[]; label: (r: any) => string; value: (r: any) => number }) {
  const total = rows.reduce((n, r) => n + (value(r) || 0), 0) || 1;
  return (
    <div className="space-y-1">
      {rows.slice(0, 8).map((r, i) => (
        <div key={i} className="flex items-center gap-2 text-xs">
          <span className="w-36 truncate">{label(r)}</span>
          <div className="flex-1 h-2 bg-slate-100 rounded"><div className="h-2 bg-accent rounded" style={{ width: `${(value(r) / total) * 100}%` }} /></div>
          <span className="w-12 text-right">{Math.round((value(r) / total) * 100)}%</span>
        </div>
      ))}
    </div>
  );
}

function AnalyticsTab({ chs }: { chs: Chs }) {
  const toast = useToast();
  const [days, setDays] = useState(28);
  const [sort, setSort] = useState('recent');
  const [type, setType] = useState('all');
  const [open, setOpen] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const ins = useQuery({ queryKey: ['yt-insights', chs.channelId, days, refresh], queryFn: () => api.get(`/youtube/channels/${chs.channelId}/insights${qs({ days, refresh: refresh ? 'true' : undefined })}`), enabled: !!chs.channelId });
  const vids = useQuery({ queryKey: ['yt-videos', chs.channelId, sort, type, refresh], queryFn: () => api.get(`/youtube/channels/${chs.channelId}/videos${qs({ sort, type, limit: 100 })}`), enabled: !!chs.channelId });
  useEffect(() => {
    if (ins.error) toast.error((ins.error as Error).message);
  }, [ins.error]); // eslint-disable-line react-hooks/exhaustive-deps
  if (chs.isLoading) return <Loading />;
  if (!chs.channels.length) return noChannel;
  const d = ins.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Picker chs={chs} />
        <select className="input w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 28, 90, 365].map((n) => <option key={n} value={n}>Last {n} days</option>)}
        </select>
        <button className="btn-outline btn-sm" onClick={() => setRefresh(Date.now())} disabled={ins.isFetching}><RefreshCw size={13} /> Refresh from YouTube</button>
        <span className="text-xs text-muted">YouTube Analytics is 48-72 hours behind; views, likes and comments counters are live. Last read {timeAgo(d?.synced_at)}.</span>
      </div>
      {ins.isLoading ? <Loading /> : d && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
            <Stat label="Subscribers" value={d.subscribers == null ? 'hidden' : num(d.subscribers)} sub={`${d.totals.net_subscribers >= 0 ? '+' : ''}${num(d.totals.net_subscribers)} in period`} />
            <Stat label="Views" value={num(d.totals.views)} sub={`${num(d.totals.engaged_views)} engaged`} />
            <Stat label="Watch time" value={`${num(d.totals.watch_hours)} h`} sub={`avg ${secs(d.totals.avg_view_duration_s)} per view`} />
            <Stat label="Likes" value={num(d.totals.likes)} />
            <Stat label="Comments · shares" value={`${num(d.totals.comments)} · ${num(d.totals.shares)}`} />
            <Stat label="Subs gained · lost" value={`${num(d.totals.subscribers_gained)} · ${num(d.totals.subscribers_lost)}`} />
          </div>
          {d.daily.length > 0 && (
            <div className="card p-4">
              <div className="text-sm font-medium mb-2">Views per day</div>
              <Bars rows={d.daily} k="views" />
              <div className="flex justify-between text-xs text-muted mt-1"><span>{d.daily[0]?.date}</span><span>{d.daily.at(-1)?.date}</span></div>
              {Object.keys(d.by_content_type ?? {}).length > 0 && (
                <div className="text-xs text-muted mt-2">{Object.entries<any>(d.by_content_type).map(([k, v]) => `${TYPE_LABEL[k] ?? k}: ${num(v.views)} views`).join(' · ')}</div>
              )}
            </div>
          )}
          <div className="grid md:grid-cols-3 gap-4">
            <div className="card p-4 text-sm">
              <div className="font-medium mb-2">Traffic sources (28 days)</div>
              {d.audience?.traffic_sources?.length ? <Share rows={d.audience.traffic_sources} label={(r) => SOURCE_LABEL[r.source] ?? r.source} value={(r) => Number(r.views) || 0} /> : <div className="text-muted text-xs">No data yet.</div>}
            </div>
            <div className="card p-4 text-sm">
              <div className="font-medium mb-2">Countries (28 days)</div>
              {d.audience?.countries?.length ? <Share rows={d.audience.countries} label={(r) => r.country} value={(r) => Number(r.views) || 0} /> : <div className="text-muted text-xs">No data yet.</div>}
            </div>
            <div className="card p-4 text-sm">
              <div className="font-medium mb-2">Age and gender (28 days)</div>
              {d.audience?.age_gender?.length ? d.audience.age_gender.filter((r: any) => r.percent > 0).slice(0, 10).map((r: any) => <div key={`${r.age}${r.gender}`} className="text-xs">{String(r.age).replace('age', '')} · {r.gender}: {pct(r.percent)}</div>) : <div className="text-muted text-xs">YouTube shows this only when enough people watched.</div>}
              {d.audience?.reach?.thumbnail_impressions != null && <div className="text-xs mt-2">Thumbnail impressions {num(d.audience.reach.thumbnail_impressions)} · click rate {pct(d.audience.reach.click_rate)}</div>}
            </div>
          </div>
        </>
      )}
      <div className="card overflow-x-auto">
        <div className="p-4 flex flex-wrap items-center gap-2 border-b border-line">
          <div className="font-medium flex-1">Videos</div>
          <select className="input w-auto" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="all">All</option><option value="shorts">Shorts</option><option value="videos">Videos</option><option value="live">Live</option>
          </select>
          <select className="input w-auto" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="recent">Newest</option><option value="views">Most views</option><option value="likes">Most likes</option><option value="watch">Most watch time</option><option value="retention">Best % watched</option><option value="subscribers">Most subscribers gained</option>
          </select>
        </div>
        {vids.isLoading ? <Loading /> : !vids.data?.videos?.length ? <div className="p-6 text-sm text-muted">No videos read yet.</div> : (
          <table className="w-full text-sm">
            <thead className="text-xs text-muted text-left"><tr>
              <th className="p-3">Video</th><th className="p-3">Views</th><th className="p-3">Avg view</th><th className="p-3">% watched</th><th className="p-3">Watch (min)</th><th className="p-3">Likes</th><th className="p-3">Comments</th><th className="p-3">Shares</th><th className="p-3">Subs +</th><th className="p-3">Views/h</th>
            </tr></thead>
            <tbody className="divide-y divide-line">
              {vids.data.videos.map((v: any) => (
                <tr key={v.video_id} className="hover:bg-slate-50 cursor-pointer" onClick={() => setOpen(v.video_id)}>
                  <td className="p-3 max-w-xs"><div className="flex items-center gap-2"><img src={v.thumbnail_url} alt="" className="w-16 h-9 rounded object-cover bg-slate-100" /><div className="min-w-0"><div className="truncate">{v.title}</div><div className="text-xs text-muted">{fmtDate(v.published_at)} · {secs(v.duration_s)}{v.is_short === true ? ' · Short' : v.is_short ? ' · Short?' : ''}{v.privacy && v.privacy !== 'public' ? ` · ${v.privacy}` : ''}</div></div></div></td>
                  <td className="p-3">{num(v.views)}</td><td className="p-3">{secs(v.avg_view_duration_s)}</td><td className="p-3">{pct(v.avg_view_percentage)}</td>
                  <td className="p-3">{v.watch_minutes != null ? num(Math.round(Number(v.watch_minutes))) : '—'}</td><td className="p-3">{num(v.likes)}</td><td className="p-3">{num(v.comments)}</td>
                  <td className="p-3">{num(v.shares)}</td><td className="p-3">{num(v.subscribers_gained)}</td><td className="p-3">{num(v.views_per_hour)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {open && <VideoModal channelId={chs.channelId} videoId={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function VideoModal({ channelId, videoId, onClose }: { channelId: string; videoId: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['yt-video', channelId, videoId], queryFn: () => api.get(`/youtube/channels/${channelId}/videos/${videoId}`) });
  const v = q.data;
  const i = v?.insights ?? {};
  return (
    <Modal open wide onClose={onClose} title="Video insights">
      {q.isLoading ? <Loading /> : q.error ? <div className="text-bad text-sm">{(q.error as Error).message}</div> : v && (
        <div className="space-y-4 text-sm">
          <div className="flex gap-3">
            <img src={v.thumbnail_url} alt="" className="w-40 h-24 rounded object-cover bg-slate-100" />
            <div className="flex-1">
              <div className="font-medium">{v.title}</div>
              <div className="text-xs text-muted mt-1">{fmtDate(v.published_at)} · {secs(v.duration_s)} · {TYPE_LABEL[v.content_type] ?? (v.content_type === 'SHORTS?' ? 'Short?' : v.content_type)}</div>
              <a className="text-xs underline" href={v.url} target="_blank" rel="noreferrer">Open on YouTube</a>
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <Stat label="Views" value={num(v.views)} sub={v.engaged_views != null ? `${num(v.engaged_views)} engaged` : undefined} />
            <Stat label="Avg view duration" value={secs(v.avg_view_duration_s)} sub={v.avg_view_percentage != null ? `${pct(v.avg_view_percentage)} of the video` : undefined} />
            <Stat label="Subscribers gained" value={num(v.subscribers_gained)} sub={v.subs_per_1000_views != null ? `${v.subs_per_1000_views} per 1000 views` : undefined} />
            <Stat label="Watch time" value={v.watch_minutes != null ? `${num(Math.round(Number(v.watch_minutes)))} min` : '—'} />
            <Stat label="Like rate" value={pct(v.like_rate_pct)} /><Stat label="Comment rate" value={pct(v.comment_rate_pct)} /><Stat label="Share rate" value={pct(v.share_rate_pct)} /><Stat label="Views per hour" value={num(v.views_per_hour)} />
          </div>
          {i.retention?.length > 0 && (
            <div><div className="font-medium mb-1">Audience retention (share of viewers still watching)</div>
              <div className="flex items-end gap-[2px] h-20">{i.retention.map((r: any, k: number) => <div key={k} className="flex-1 bg-accent/70 rounded-t" style={{ height: `${Math.min(100, Number(r.watching) * 100)}%` }} title={`${Math.round(Number(r.at) * 100)}% into the video: ${Math.round(Number(r.watching) * 100)}% watching${r.vs_similar != null ? `, vs similar videos ${r.vs_similar}` : ''}`} />)}</div>
              <div className="flex justify-between text-xs text-muted"><span>start</span><span>end</span></div>
            </div>
          )}
          {i.traffic_sources?.length > 0 && <div><div className="font-medium mb-1">Where views came from</div><Share rows={i.traffic_sources} label={(r) => SOURCE_LABEL[r.source] ?? r.source} value={(r) => Number(r.views) || 0} /></div>}
          <div className="grid md:grid-cols-2 gap-3">
            {i.countries?.length > 0 && <div><div className="font-medium mb-1">Countries</div><Share rows={i.countries} label={(r) => r.country} value={(r) => Number(r.views) || 0} /></div>}
            {i.subscribed?.length > 0 && <div><div className="font-medium mb-1">Subscribers vs others</div>{i.subscribed.map((s: any) => <div key={s.status} className="text-xs">{s.status === 'SUBSCRIBED' ? 'Subscribed' : 'Not subscribed'}: {num(s.views)} views, avg {secs(s.avg_view_duration_s)}</div>)}</div>}
          </div>
          {i.daily?.length > 1 && <div><div className="font-medium mb-1">Views per day</div><Bars rows={i.daily} k="views" /></div>}
          {v.snapshots?.length > 1 && (
            <div><div className="font-medium mb-1">Views over time (igauto snapshots)</div>
              {v.snapshots.slice(-10).map((t: any) => <div key={t.taken_at} className="text-xs">{fmtDate(t.taken_at)} · {num(t.views)} views · {num(t.likes)} likes</div>)}
            </div>
          )}
          <div className="text-xs text-muted">{v.data_delay}</div>
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- comments

function CommentsTab({ chs }: { chs: Chs }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [view, setView] = useState<'all' | 'unanswered' | 'held'>('all');
  const [replyTo, setReplyTo] = useState<any | null>(null);
  const [text, setText] = useState('');
  const [video, setVideo] = useState('');
  const vids = useQuery({ queryKey: ['yt-videos', chs.channelId, 'recent', 'all', 0], queryFn: () => api.get(`/youtube/channels/${chs.channelId}/videos${qs({ sort: 'recent', limit: 30 })}`), enabled: !!chs.channelId });
  const list = useQuery({
    queryKey: ['yt-comments', chs.channelId, video, view],
    queryFn: () => api.get<any[]>(`/youtube/comments${qs({ channel_id: chs.channelId, video_id: video, unanswered: view === 'unanswered' ? 'true' : undefined, moderation: view === 'held' ? 'heldForReview' : undefined, limit: 200 })}`),
    enabled: !!chs.channelId,
  });
  const inv = () => qc.invalidateQueries({ queryKey: ['yt-comments'] });
  const check = useMutation({ mutationFn: () => (video ? api.post(`/youtube/channels/${chs.channelId}/videos/${video}/comments/fetch`, { limit: 100, held: view === 'held' }) : api.post(`/youtube/channels/${chs.channelId}/comments/check`)), onSuccess: () => { inv(); toast.ok('Comments read from YouTube'); }, onError: (e: Error) => toast.error(e.message) });
  const send = useMutation({ mutationFn: () => api.post(`/youtube/channels/${chs.channelId}/comments/${encodeURIComponent(replyTo.comment_id)}/reply`, { text }), onSuccess: () => { inv(); setReplyTo(null); setText(''); toast.ok('Reply posted'); }, onError: (e: Error) => toast.error(e.message) });
  const mod = useMutation({ mutationFn: ({ c, action }: { c: any; action: string }) => api.post(`/youtube/channels/${chs.channelId}/comments/${encodeURIComponent(c.comment_id)}/moderate`, { action }), onSuccess: (r: any) => { inv(); toast.ok(r?.note ?? 'Done'); }, onError: (e: Error) => toast.error(e.message) });
  if (chs.isLoading) return <Loading />;
  if (!chs.channels.length) return noChannel;
  return (
    <div className="card">
      <div className="p-4 flex flex-wrap items-center gap-2 border-b border-line">
        <Picker chs={chs} />
        <select className="input w-auto max-w-xs" value={video} onChange={(e) => setVideo(e.target.value)}>
          <option value="">All videos</option>
          {(vids.data?.videos ?? []).map((v: any) => <option key={v.video_id} value={v.video_id}>{String(v.title ?? '').slice(0, 50)}</option>)}
        </select>
        <select className="input w-auto" value={view} onChange={(e) => setView(e.target.value as any)}>
          <option value="all">All comments</option><option value="unanswered">Not answered</option><option value="held">Held for review</option>
        </select>
        <button className="btn-outline btn-sm" onClick={() => check.mutate()} disabled={check.isPending}><RefreshCw size={13} /> Read from YouTube</button>
        <span className="text-xs text-muted">igauto reads new comments every 10 minutes.</span>
      </div>
      {list.isLoading ? <Loading /> : !list.data?.length ? <div className="p-6 text-sm text-muted">No comments here yet.</div> : (
        <div className="divide-y divide-line">
          {list.data.map((c) => (
            <div key={c.id} className={`p-4 flex gap-3 ${c.parent_id ? 'pl-10' : ''}`}>
              {c.author_image ? <img src={c.author_image} alt="" className="w-7 h-7 rounded-full" /> : <MessageSquare size={16} className="text-muted mt-1 shrink-0" />}
              <div className="flex-1 min-w-0">
                <div className="text-sm">
                  <span className="font-medium">{c.owner ? 'You' : c.author_name || 'someone'}</span> <span className="text-xs text-muted">· {timeAgo(c.created_at)}</span>{' '}
                  {c.moderation === 'heldForReview' && <Badge tone="amber">held for review</Badge>}
                  {c.moderation === 'likelySpam' && <Badge tone="amber">likely spam</Badge>}
                  {c.moderation === 'rejected' && <Badge tone="gray">hidden</Badge>}
                </div>
                <div className="text-sm whitespace-pre-line">{c.text}</div>
                {c.reply_text && <div className="text-xs text-muted mt-1">Replied: {c.reply_text}</div>}
                {c.video_title && <div className="text-xs text-muted mt-1 truncate">On: {c.video_title}</div>}
              </div>
              {!c.owner ? (
                <div className="flex items-start gap-1">
                  {c.moderation === 'published' && <button className="btn-ghost btn-sm" title="Reply" onClick={() => { setReplyTo(c); setText(''); }}><Reply size={13} /></button>}
                  {c.moderation !== 'published' && <button className="btn-ghost btn-sm" title="Approve (make public)" onClick={() => mod.mutate({ c, action: 'approve' })}><CheckCircle2 size={13} /></button>}
                  {c.moderation === 'published' && <button className="btn-ghost btn-sm" title="Hold for review" onClick={() => mod.mutate({ c, action: 'hold' })}><Hourglass size={13} /></button>}
                  {c.moderation !== 'rejected' && <button className="btn-ghost btn-sm" title="Hide" onClick={() => mod.mutate({ c, action: 'hide' })}><EyeOff size={13} /></button>}
                  <button className="btn-ghost btn-sm text-bad" title="Hide and hide this user on your channel" onClick={() => confirm(`Hide this comment and hide ${c.author_name ?? 'this user'} from your channel?`) && mod.mutate({ c, action: 'hide_and_ban' })}><Ban size={13} /></button>
                </div>
              ) : (
                <button className="btn-ghost btn-sm text-bad" title="Delete your comment" onClick={() => confirm('Delete your comment on YouTube?') && mod.mutate({ c, action: 'delete' })}><Trash2 size={13} /></button>
              )}
            </div>
          ))}
        </div>
      )}
      {replyTo && (
        <Modal open onClose={() => setReplyTo(null)} title={`Reply to ${replyTo.author_name ?? 'comment'}`} footer={<><button className="btn-outline" onClick={() => setReplyTo(null)}>Close</button><button className="btn-accent" disabled={!text.trim() || send.isPending} onClick={() => send.mutate()}>{send.isPending ? <Spinner /> : 'Post reply'}</button></>}>
          <div className="text-sm text-muted mb-2">{replyTo.text}</div>
          <textarea className="input" rows={3} maxLength={10000} value={text} onChange={(e) => setText(e.target.value)} placeholder="Your public reply" />
        </Modal>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- auto-replies

const MOD_LABEL: Record<string, string> = { none: '', hold: 'hold for review', hide: 'hide', hide_and_ban: 'hide + hide user' };

function AutoRepliesTab({ chs }: { chs: Chs }) {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['yt-autos'], queryFn: () => api.get<any[]>('/youtube/automations') });
  const [edit, setEdit] = useState<any | null>(null);
  const inv = () => qc.invalidateQueries({ queryKey: ['yt-autos'] });
  const toggle = useMutation({ mutationFn: (a: any) => api.patch(`/youtube/automations/${a.id}`, { active: !a.active }), onSuccess: inv, onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/youtube/automations/${id}`), onSuccess: () => { inv(); toast.ok('Deleted'); }, onError: (e: Error) => toast.error(e.message) });
  return (
    <div className="space-y-4">
      <div className="rounded-lg bg-slate-50 text-sm p-3">
        When a new comment on your video matches, igauto replies to it in public (one of your replies at random) and/or moderates it (hold, hide, or hide the user). YouTube has no DMs, so this is the YouTube version of comment automation. Each reply or moderation uses 50 of your project's 10,000 daily quota units; rules pause for the day at the budget in Settings &gt; YouTube app.
      </div>
      <div className="card">
        <div className="p-4 flex items-center border-b border-line">
          <div className="font-medium flex-1">Comment auto-replies</div>
          <button className="btn-accent btn-sm" onClick={() => setEdit({})}><Plus size={13} /> New rule</button>
        </div>
        {list.isLoading ? <Loading /> : !list.data?.length ? <div className="p-6 text-sm text-muted">No rules yet.</div> : (
          <div className="divide-y divide-line">
            {list.data.map((a) => (
              <div key={a.id} className="p-4 flex items-center gap-3">
                <Toggle checked={a.active} onChange={() => toggle.mutate(a)} />
                <div className="flex-1 min-w-0">
                  <div className="font-medium">{a.name}</div>
                  <div className="text-xs text-muted">
                    {a.match_type === 'any' ? 'Any comment' : `${a.match_type === 'exact' ? 'Exactly' : 'Contains'}: ${a.keywords.join(', ')}`}
                    {' · '}{a.channel_title ?? 'all channels'}{a.video_ids.length ? ` · ${a.video_ids.length} video(s)` : ' · every video'}
                    {a.replies.length ? ` · ${a.replies.length} repl${a.replies.length === 1 ? 'y' : 'ies'}` : ''}{a.moderation !== 'none' ? ` · ${MOD_LABEL[a.moderation]}` : ''}
                    {' · '}fired {a.fired_count}×{a.last_fired_at ? `, last ${timeAgo(a.last_fired_at)}` : ''}
                  </div>
                </div>
                <button className="btn-ghost btn-sm" onClick={() => setEdit(a)}><Pencil size={13} /></button>
                <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Delete "${a.name}"?`) && del.mutate(a.id)}><Trash2 size={13} /></button>
              </div>
            ))}
          </div>
        )}
      </div>
      {edit && <AutoReplyEditor initial={edit} chs={chs} onClose={() => setEdit(null)} />}
    </div>
  );
}

function AutoReplyEditor({ initial, chs, onClose }: { initial: any; chs: Chs; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(initial.name ?? '');
  const [channelId, setChannelId] = useState<string>(initial.channel_id ?? '');
  const [matchType, setMatchType] = useState(initial.match_type ?? 'contains');
  const [keywords, setKeywords] = useState<string[]>(initial.keywords ?? []);
  const [videoIds, setVideoIds] = useState<string[]>(initial.video_ids ?? []);
  const [replies, setReplies] = useState<string[]>(initial.id ? initial.replies : ['', '', '']);
  const [moderation, setModeration] = useState<string>(initial.moderation ?? 'none');
  const [once, setOnce] = useState<boolean>(initial.once_per_user ?? true);
  const hides = moderation === 'hide' || moderation === 'hide_and_ban';
  const save = useMutation({
    mutationFn: () => {
      const body = { name, channel_id: channelId || null, match_type: matchType, keywords, video_ids: videoIds, replies: hides ? [] : replies.map((r) => r.trim()).filter(Boolean), moderation, once_per_user: once };
      return initial.id ? api.patch(`/youtube/automations/${initial.id}`, body) : api.post('/youtube/automations', body);
    },
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ['yt-autos'] }); toast.ok(r?.note ?? 'Saved'); onClose(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open wide onClose={onClose} title={initial.id ? 'Edit rule' : 'New comment rule'} footer={<><button className="btn-outline" onClick={onClose}>Close</button><button className="btn-accent" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>{save.isPending ? <Spinner /> : 'Save'}</button></>}>
      <div className="grid md:grid-cols-2 gap-4">
        <div className="space-y-3">
          <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Comment PLAN" /></Field>
          <Field label="Channel">
            <select className="input" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
              <option value="">All YouTube channels</option>
              {chs.channels.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
            </select>
          </Field>
          <Field label="When a comment">
            <select className="input" value={matchType} onChange={(e) => setMatchType(e.target.value)}>
              <option value="contains">contains a keyword</option><option value="exact">is exactly a keyword</option><option value="any">is any comment</option>
            </select>
          </Field>
          {matchType !== 'any' && <Field label="Keywords" hint="Not case sensitive. Short words match as whole words."><TagInput value={keywords} onChange={setKeywords} placeholder="plan, link, price" /></Field>}
          <Field label="Only on these videos (optional)" hint="Video ids or links. Empty = every video."><TagInput value={videoIds} onChange={(v) => setVideoIds(v.map((x) => x.match(/(?:v=|shorts\/|youtu\.be\/)([A-Za-z0-9_-]{11})/)?.[1] ?? x.trim()))} placeholder="https://youtu.be/..." /></Field>
        </div>
        <div className="space-y-3">
          <Field label="Then">
            <select className="input" value={moderation} onChange={(e) => setModeration(e.target.value)}>
              <option value="none">Reply</option>
              <option value="hold">Reply and hold for review</option>
              <option value="hide">Hide the comment (no reply)</option>
              <option value="hide_and_ban">Hide the comment and hide the user on my channel</option>
            </select>
          </Field>
          {!hides && (
            <Field label="Replies" hint="igauto picks one at random. Use a few different ones: YouTube may hold repeated replies as spam, and often holds replies with links. {name} is filled in.">
              <div className="space-y-2">
                {replies.map((r, i) => (
                  <textarea key={i} className="input text-sm" rows={2} maxLength={10000} value={r} onChange={(e) => setReplies(replies.map((x, j) => (j === i ? e.target.value : x)))} placeholder={i === 0 ? 'Hey {name}! The template is in the description 🙌' : 'Another way to say it'} />
                ))}
                {replies.length < 10 && <button className="btn-ghost btn-sm" onClick={() => setReplies([...replies, ''])}><Plus size={12} /> Add a reply</button>}
              </div>
            </Field>
          )}
          {!hides && <Toggle checked={once} onChange={setOnce} label="Reply to each person only once" />}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- channels & setup

function ChannelsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { isOwner, isClient } = useWorkspace();
  const app = useQuery({ queryKey: ['yt-app'], queryFn: () => api.get('/settings/youtube-app') });
  const channels = useQuery({ queryKey: ['yt-channels'], queryFn: () => api.get<YTChannel[]>('/youtube/channels') });
  const ws = encodeURIComponent(currentWorkspaceId());
  const inv = () => qc.invalidateQueries({ queryKey: ['yt-channels'] });
  const sync = useMutation({ mutationFn: (id: string) => api.post(`/youtube/channels/${id}/sync`), onSuccess: () => { inv(); toast.ok('Channel updated'); }, onError: (e: Error) => toast.error(e.message) });
  const patch = useMutation({ mutationFn: ({ id, body }: { id: string; body: any }) => api.patch(`/youtube/channels/${id}`, body), onSuccess: inv, onError: (e: Error) => toast.error(e.message) });
  const remove = useMutation({ mutationFn: (id: string) => api.del(`/youtube/channels/${id}`), onSuccess: (r: any) => { inv(); toast.ok(r?.waiting_note ?? 'Disconnected'); }, onError: (e: Error) => toast.error(e.message) });
  if (app.isLoading || channels.isLoading) return <Loading />;
  const ready = !!app.data?.configured;
  return (
    <div className="grid lg:grid-cols-5 gap-5">
      <div className="lg:col-span-3 space-y-4">
        <div className="card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div>
              <div className="font-semibold">Connected YouTube channels</div>
              <p className="text-xs text-muted">Each channel belongs to this workspace. On Google's screen, pick the channel and allow everything.</p>
            </div>
            {ready && <a className="btn-accent" href={`/oauth/youtube/start?workspace=${ws}`}><SquarePlay size={14} /> Connect YouTube</a>}
          </div>
          {!ready && <div className="rounded-lg bg-amber-50 text-warn text-sm p-3">{isClient ? 'YouTube is not set up yet. Ask your agency to add the Google app.' : 'Add your Google OAuth client first (right side), then connect your channel here.'}</div>}
          {!channels.data?.length ? (ready && <div className="text-sm text-muted py-4">No YouTube channel yet.</div>) : (
            <div className="divide-y divide-line">
              {channels.data.map((a) => (
                <div key={a.id} className="py-3">
                  <div className="flex items-center gap-3">
                    <Avatar src={a.thumbnail_url} name={a.title} size={40} />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium flex items-center gap-2 flex-wrap">
                        {a.title} {a.handle && <span className="text-muted font-normal">@{a.handle}</span>}
                        <Badge tone={statusTone(a.status)}>{a.status.replace('_', ' ')}</Badge>
                      </div>
                      <div className="text-xs text-muted">{a.hidden_subscriber_count ? 'subscribers hidden' : `${num(a.subscriber_count)} subscribers`} · {num(a.view_count)} views · {num(a.video_count)} videos · updated {timeAgo(a.last_synced_at)}</div>
                      {a.status_message && <div className={`text-xs mt-0.5 ${a.status === 'active' ? 'text-warn' : 'text-bad'}`}>{a.status_message}</div>}
                      {a.missing_scopes.length > 0 && <div className="text-xs text-warn mt-0.5">Missing permissions. Reconnect and allow everything on Google's screen.</div>}
                    </div>
                    <a className="btn-ghost btn-sm" href={a.channel_url} target="_blank" rel="noreferrer" title="Open channel"><ExternalLink size={13} /></a>
                    <button className="btn-ghost btn-sm" onClick={() => sync.mutate(a.id)} disabled={sync.isPending} title="Refresh"><RefreshCw size={13} /></button>
                    <button className="btn-ghost btn-sm text-bad" onClick={() => confirm(`Disconnect "${a.title}"? Its stats, comments and posts waiting to upload are removed from igauto (nothing is deleted on YouTube).`) && remove.mutate(a.id)} title="Disconnect"><Trash2 size={13} /></button>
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
        {!isClient && <YouTubeAppCard canEdit={isOwner} />}
      </div>
    </div>
  );
}

function SetupGuide({ data }: { data: any }) {
  return (
    <div className="card p-5 text-sm space-y-2">
      <div className="font-semibold">How to set up YouTube</div>
      <ol className="list-decimal pl-5 space-y-1.5">
        <li>Sign in to <a className="underline" href="https://console.cloud.google.com" target="_blank" rel="noreferrer">console.cloud.google.com</a> with the Google account that owns your YouTube channel.</li>
        <li>In APIs &amp; Services &gt; Library, enable <strong>YouTube Data API v3</strong> and <strong>YouTube Analytics API</strong>.</li>
        <li>In Google Auth Platform, choose the <strong>Personal</strong> audience (only your own Google account can log in, no Google review and no 7-day logout), and create an OAuth client of type <strong>Web application</strong>.</li>
        <li>Authorized redirect URI: <span className="font-mono text-xs">{data?.redirect_uri}</span>. Authorized JavaScript origin: <span className="font-mono text-xs">{data?.javascript_origin}</span>.</li>
        <li>Paste the Client ID and Client secret on the right, then press Connect YouTube and pick your channel.</li>
      </ol>
      <p className="text-xs text-muted">YouTube has no DMs in its API. Comments are read every 10 minutes (YouTube has no comment webhooks). Competitor channels are read with the official YouTube Data API on the Competitors page, no Apify needed.</p>
    </div>
  );
}

export function YouTubeAppCard({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading } = useQuery({ queryKey: ['yt-app'], queryFn: () => api.get('/settings/youtube-app') });
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [budget, setBudget] = useState('8000');
  useEffect(() => {
    if (data?.client_id) setClientId(data.client_id);
    if (data?.daily_budget) setBudget(String(data.daily_budget));
  }, [data]);
  const save = useMutation({
    mutationFn: () => api.put('/settings/youtube-app', { client_id: clientId.trim(), client_secret: secret.trim() || undefined, api_key: apiKey.trim() || undefined, daily_budget: Number(budget) }),
    onSuccess: () => { setSecret(''); setApiKey(''); qc.invalidateQueries({ queryKey: ['yt-app'] }); toast.ok('YouTube app saved'); },
    onError: (e: Error) => toast.error(e.message),
  });
  const dropKey = useMutation({ mutationFn: () => api.put('/settings/youtube-app', { client_id: clientId.trim(), api_key: '' }), onSuccess: () => { qc.invalidateQueries({ queryKey: ['yt-app'] }); toast.ok('API key removed'); }, onError: (e: Error) => toast.error(e.message) });
  if (isLoading) return <Loading />;
  const q = data?.quota;
  return (
    <div className="space-y-4">
      <form className="card p-5" onSubmit={(e: FormEvent) => { e.preventDefault(); save.mutate(); }}>
        <div className="font-semibold mb-1 flex items-center gap-2">YouTube app (Google OAuth client) {data?.configured ? <Badge tone="green">saved</Badge> : <Badge tone="amber">not set</Badge>}</div>
        <p className="text-xs text-muted mb-3">From Google Cloud &gt; Google Auth Platform &gt; Clients. Stored encrypted.</p>
        <Field label="Client ID"><input className="input font-mono text-xs" value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="1234567890-abc.apps.googleusercontent.com" required disabled={!canEdit} /></Field>
        <Field label="Client secret" hint={data?.configured ? 'Saved. Leave empty to keep it.' : 'Starts with GOCSPX-. It is never shown again.'}>
          <input className="input font-mono" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={data?.configured ? '••••••••••••' : ''} required={!data?.configured} disabled={!canEdit} />
        </Field>
        <Field label="API key (optional)" hint={data?.has_api_key ? 'Saved. Used to read competitor channels. Leave empty to keep it.' : 'Only for reading public data (competitor channels) before a channel is connected. Without it igauto uses your channel login.'}>
          <input className="input font-mono text-xs" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={data?.has_api_key ? '••••••••••••' : 'AIza...'} disabled={!canEdit} />
        </Field>
        {data?.has_api_key && canEdit && <button type="button" className="btn-ghost btn-sm mb-3" onClick={() => dropKey.mutate()}>Remove API key</button>}
        <Field label="Daily budget for automatic work (quota units)" hint="Auto-replies, first comments and scans stop for the day at this many units, so your own uploads and edits still work. Google gives 10,000 a day."><input className="input" type="number" min={500} step={500} value={budget} onChange={(e) => setBudget(e.target.value)} disabled={!canEdit} /></Field>
        <Field label="Authorized redirect URI (paste into the OAuth client)"><CopyField value={data?.redirect_uri ?? ''} /></Field>
        <Field label="Authorized JavaScript origin"><CopyField value={data?.javascript_origin ?? ''} /></Field>
        {canEdit && <button className="btn-primary" disabled={save.isPending}>{save.isPending ? <Spinner /> : 'Save'}</button>}
      </form>
      {q && (
        <div className="card p-5 text-sm space-y-1">
          <div className="font-semibold flex items-center gap-2"><Gauge size={15} /> Quota today (Pacific day {q.day_pacific})</div>
          <div>Shared: {num(q.shared_units_used)} of {num(q.shared_units_limit)} units (automatic work stops at {num(q.background_budget)})</div>
          <div>Uploads: {q.uploads_used} of {q.uploads_limit} · Searches: {q.searches_used} of {q.searches_limit}</div>
          <p className="text-xs text-muted">{q.note}</p>
        </div>
      )}
    </div>
  );
}
