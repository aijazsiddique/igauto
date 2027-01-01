import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Plus, Trash2, XCircle, RotateCcw, ExternalLink, Image as ImageIcon, MessageSquare } from 'lucide-react';
import { api, qs, fmtDate } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, Empty, Field, Loading, Modal, PageHeader, Tabs, Toggle, statusTone, useToast } from '../components/ui';
import { UploadButton } from '../components/MessageEditor';

const TYPES = [
  { id: 'image', label: 'Photo post' },
  { id: 'carousel', label: 'Carousel (2 to 10)' },
  { id: 'reel', label: 'Reel' },
  { id: 'story_image', label: 'Story (photo)' },
  { id: 'story_video', label: 'Story (video)' },
];

export function PostsPage() {
  const { accountId, accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const [tab, setTab] = useState('scheduled');
  const [open, setOpen] = useState(false);
  const [commentFor, setCommentFor] = useState<any | null>(null);
  const posts = useQuery({ queryKey: ['posts', accountId], queryFn: () => api.get<any[]>(`/posts${qs({ account_id: accountId })}`), refetchInterval: 10000 });
  const igAcc = accountId || accounts[0]?.id;
  const media = useQuery({ queryKey: ['ig-media', igAcc, 'posts'], queryFn: () => api.get(`/accounts/${igAcc}/media?limit=30`), enabled: tab === 'published' && !!igAcc, retry: false });
  const act = useMutation({
    mutationFn: ({ id, a }: { id: string; a: 'cancel' | 'retry' | 'delete' }) => (a === 'delete' ? api.del(`/posts/${id}`) : api.post(`/posts/${id}/${a}`)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['posts'] }),
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div>
      <PageHeader
        title="Publishing"
        subtitle="Publish or schedule photos, carousels, reels and stories."
        actions={<button className="btn-accent" onClick={() => setOpen(true)} disabled={!accounts.length}><Plus size={15} /> New post</button>}
      />
      <Tabs tabs={[{ id: 'scheduled', label: 'Scheduled & history' }, { id: 'published', label: 'On Instagram' }]} value={tab} onChange={setTab} />
      {tab === 'scheduled' ? (
        posts.isLoading ? <Loading /> : !posts.data?.length ? (
          <Empty icon={<CalendarClock size={18} />} title="Nothing scheduled">Upload your media here or paste a public link, add a caption and pick a time.</Empty>
        ) : (
          <div className="card overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className="th">Media</th><th className="th">Caption</th><th className="th">Type</th><th className="th">When</th><th className="th">Status</th><th className="th" /></tr></thead>
              <tbody>
                {posts.data.map((p) => (
                  <tr key={p.id}>
                    <td className="td">
                      <div className="flex -space-x-2">
                        {p.media_urls.slice(0, 3).map((u: string, i: number) => /\.(mp4|mov|webm)/i.test(u)
                          ? <div key={i} className="w-10 h-10 rounded-md bg-ink text-white text-[9px] flex items-center justify-center border-2 border-white">video</div>
                          : <img key={i} src={u} alt="" className="w-10 h-10 rounded-md object-cover border-2 border-white bg-line" />)}
                      </div>
                    </td>
                    <td className="td text-xs max-w-xs">
                      <div className="truncate">{p.caption || <span className="text-muted">No caption</span>}</div>
                      <div className="text-muted">@{p.account_username}</div>
                      {p.first_comment && <FirstCommentLine p={p} />}
                    </td>
                    <td className="td text-xs">
                      {TYPES.find((t) => t.id === p.post_type)?.label}
                      {p.is_ai_generated && (
                        <div className="mt-1" title={p.ai_label_confirmed === true ? 'Instagram confirms the AI info label is on this post' : p.ai_label_confirmed === false ? 'Instagram reports no AI label on the published post' : 'AI info label requested'}>
                          <Badge tone={p.ai_label_confirmed === false ? 'amber' : 'accent'}>AI label{p.ai_label_confirmed === true ? ' ✓' : p.ai_label_confirmed === false ? ' missing' : ''}</Badge>
                        </div>
                      )}
                    </td>
                    <td className="td text-xs">{fmtDate(p.scheduled_at)}</td>
                    <td className="td">
                      <Badge tone={statusTone(p.status)}>{p.status}</Badge>
                      {p.error && <div className="text-[11px] text-bad max-w-[200px] truncate" title={p.error}>{p.error}</div>}
                    </td>
                    <td className="td text-right whitespace-nowrap">
                      {p.permalink && <a className="btn-ghost btn-sm" href={p.permalink} target="_blank" rel="noreferrer" title="Open"><ExternalLink size={14} /></a>}
                      {canEditComment(p) && <button className="btn-ghost btn-sm" onClick={() => setCommentFor(p)} title={p.status === 'published' ? (p.first_comment_status === 'failed' ? 'Try the first comment again' : 'Add a first comment now') : 'First comment'}><MessageSquare size={14} /></button>}
                      {p.status === 'scheduled' && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, a: 'cancel' })} title="Cancel"><XCircle size={14} /></button>}
                      {p.status === 'failed' && <button className="btn-ghost btn-sm" onClick={() => act.mutate({ id: p.id, a: 'retry' })} title="Retry"><RotateCcw size={14} /></button>}
                      {p.status !== 'publishing' && <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Remove from the list? (Does not delete it from Instagram)') && act.mutate({ id: p.id, a: 'delete' })} title="Remove"><Trash2 size={14} /></button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : media.isLoading ? <Loading /> : media.error ? <p className="text-sm text-bad">{(media.error as Error).message}</p> : (
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
          {(media.data?.data ?? []).map((m: any) => (
            <a key={m.id} href={m.permalink} target="_blank" rel="noreferrer" className="card overflow-hidden group">
              {m.thumbnail_url || m.media_url ? <img src={m.thumbnail_url ?? m.media_url} alt="" className="aspect-square object-cover w-full" /> : <div className="aspect-square bg-line flex items-center justify-center"><ImageIcon size={18} /></div>}
              <div className="p-2 text-[11px]">
                <div className="truncate">{m.caption ?? ''}</div>
                <div className="text-muted">❤ {m.like_count ?? 0} · 💬 {m.comments_count ?? 0}</div>
              </div>
            </a>
          ))}
        </div>
      )}
      {open && <PostEditor onClose={() => setOpen(false)} />}
      {commentFor && <FirstCommentDialog post={commentFor} onClose={() => setCommentFor(null)} />}
    </div>
  );
}

function PostEditor({ onClose }: { onClose: () => void }) {
  const { accountId, accounts } = useAccounts();
  const qc = useQueryClient();
  const toast = useToast();
  const [acc, setAcc] = useState(accountId || accounts[0]?.id || '');
  const [type, setType] = useState('image');
  const [urls, setUrls] = useState<string[]>(['']);
  const [caption, setCaption] = useState('');
  const [shareToFeed, setShareToFeed] = useState(true);
  const [aiLabel, setAiLabel] = useState(false);
  const [firstComment, setFirstComment] = useState('');
  const [when, setWhen] = useState<'now' | 'later'>('later');
  const [at, setAt] = useState('');
  const limit = useQuery({ queryKey: ['publish-limit', acc], queryFn: () => api.get(`/accounts/${acc}/publishing-limit`), enabled: !!acc, retry: false });
  const create = useMutation({
    mutationFn: () =>
      api.post('/posts', {
        account_id: acc,
        post_type: type,
        media_urls: urls.map((u) => u.trim()).filter(Boolean),
        caption,
        share_to_feed: shareToFeed,
        is_ai_generated: aiLabel,
        first_comment: !type.startsWith('story') && firstComment.trim() ? firstComment : undefined,
        scheduled_at: when === 'later' && at ? new Date(at).toISOString() : undefined,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['posts'] });
      toast.ok(when === 'now' ? 'Publishing…' : 'Scheduled');
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const multi = type === 'carousel';
  const accept = type === 'reel' || type === 'story_video' ? 'video/mp4,video/quicktime' : multi ? 'image/jpeg,video/mp4' : 'image/jpeg';
  const usage = limit.data?.data?.[0];
  return (
    <Modal open wide onClose={onClose} title="New post" footer={<>
      <button className="btn-outline" onClick={onClose}>Cancel</button>
      <button className="btn-accent" disabled={create.isPending || (when === 'later' && !at)} onClick={() => create.mutate()}>{when === 'now' ? 'Publish now' : 'Schedule'}</button>
    </>}>
      <div className="grid sm:grid-cols-2 gap-x-4">
        <Field label="Account" hint={usage ? `${usage.quota_usage} of ${usage.config?.quota_total ?? 100} posts used in the last 24 hours` : undefined}>
          <select className="input" value={acc} onChange={(e) => setAcc(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>@{a.username}</option>)}
          </select>
        </Field>
        <Field label="Type">
          <select className="input" value={type} onChange={(e) => { setType(e.target.value); setUrls(e.target.value === 'carousel' ? ['', ''] : ['']); }}>
            {TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </Field>
      </div>
      <div className="label">Media {multi ? '(2 to 10 items)' : ''}</div>
      <div className="space-y-2 mb-1">
        {urls.map((u, i) => (
          <div key={i} className="flex gap-2">
            <input className="input" placeholder="https://… public link, Google Drive or Dropbox share link" value={u} onChange={(e) => setUrls(urls.map((x, j) => (j === i ? e.target.value : x)))} />
            <UploadButton accept={accept} label="" onUploaded={(url) => setUrls(urls.map((x, j) => (j === i ? url : x)))} />
            {multi && urls.length > 2 && <button className="btn-ghost btn-sm" onClick={() => setUrls(urls.filter((_, j) => j !== i))} aria-label="Remove"><Trash2 size={13} /></button>}
          </div>
        ))}
        {multi && urls.length < 10 && <button className="btn-ghost btn-sm text-accent-2" onClick={() => setUrls([...urls, ''])}><Plus size={13} /> Add item</button>}
      </div>
      <p className="text-[11px] text-muted mb-4">Upload here, or paste a public link. Google Drive and Dropbox share links work too (Drive: share as "Anyone with the link"): igauto downloads the file, checks it and fixes the format when it can. Reels: 3 seconds to 15 minutes, up to 300 MB, 9:16 recommended. Feed photos: between 4:5 and 1.91:1.</p>
      {!type.startsWith('story') && (
        <Field label="Caption"><textarea className="input" rows={4} maxLength={2200} value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="Write a caption… #hashtags @mentions" /></Field>
      )}
      {!type.startsWith('story') && (
        <Field label="First comment (optional)" hint="igauto adds this comment on the post right after it goes live, usually within a minute. Instagram's API can't pin comments, so pin it in the Instagram app: press and hold the comment (swipe left on iPhone), then tap the pin.">
          <textarea className="input" rows={2} maxLength={2200} value={firstComment} onChange={(e) => setFirstComment(e.target.value)} placeholder="e.g. Comment BUDGET and I'll DM you the free sheet 👇 #budgeting" />
        </Field>
      )}
      {type === 'reel' && <label className="text-sm flex items-center gap-1.5 mb-3"><input type="checkbox" checked={shareToFeed} onChange={(e) => setShareToFeed(e.target.checked)} /> Also show in the main feed</label>}
      <div className="mb-4">
        <Toggle checked={aiLabel} onChange={setAiLabel} label="AI label" />
        <p className="text-[11px] text-muted mt-1">Adds Instagram's "AI info" label, the same as the AI label switch in the Instagram app. Turn it on when the photo or video was made or edited with AI. Instagram may show realistic AI content to fewer new people if it has no label.</p>
      </div>
      <div className="flex gap-4 text-sm items-center flex-wrap">
        <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Publish now</label>
        <label className="flex items-center gap-1.5"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Schedule</label>
        {when === 'later' && <input type="datetime-local" className="input w-56" value={at} onChange={(e) => setAt(e.target.value)} aria-label="Publish at" />}
      </div>
    </Modal>
  );
}

function canEditComment(p: any) {
  if (p.post_type?.startsWith('story')) return false;
  if (p.status === 'scheduled' || p.status === 'failed') return true;
  return p.status === 'published' && (!p.first_comment_status || p.first_comment_status === 'failed');
}

function FirstCommentLine({ p }: { p: any }) {
  const st = p.first_comment_status as string | null;
  const label = st === 'posted' ? 'First comment posted' : st === 'pending' ? 'Posting first comment…' : st === 'failed' ? 'First comment failed' : 'First comment';
  const tone = st === 'posted' ? 'green' : st === 'failed' ? 'red' : st === 'pending' ? 'amber' : 'gray';
  return (
    <div className="mt-1 text-[11px]" title={p.first_comment}>
      <Badge tone={tone as any}>{label}</Badge>
      <div className="truncate text-muted mt-0.5">💬 {p.first_comment}</div>
      {st === 'posted' && p.permalink && <a className="text-accent-2" href={p.permalink} target="_blank" rel="noreferrer">Pin it in Instagram</a>}
      {st === 'failed' && p.first_comment_error && <div className="text-bad truncate" title={p.first_comment_error}>{p.first_comment_error}</div>}
    </div>
  );
}

function FirstCommentDialog({ post, onClose }: { post: any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState<string>(post.first_comment ?? '');
  const live = post.status === 'published';
  const save = useMutation({
    mutationFn: () => api.put(`/posts/${post.id}/first-comment`, { text }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['posts'] });
      toast.ok(live ? 'Posting the comment…' : text.trim() ? 'First comment saved' : 'First comment removed');
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Modal open onClose={onClose} title="First comment" footer={<>
      <button className="btn-outline" onClick={onClose}>Cancel</button>
      <button className="btn-accent" disabled={save.isPending || (live && !text.trim())} onClick={() => save.mutate()}>{live ? 'Post comment now' : 'Save'}</button>
    </>}>
      <Field label="Comment" hint={live ? 'This post is already on Instagram, so the comment goes up right away and everyone can see it.' : 'igauto adds it right after the post goes live. Leave it empty to remove it.'}>
        <textarea className="input" rows={3} maxLength={2200} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <p className="text-[11px] text-muted">Instagram's API can't pin comments. To pin it, open the post in the Instagram app, press and hold the comment (swipe left on iPhone) and tap the pin.</p>
    </Modal>
  );
}
