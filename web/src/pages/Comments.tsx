import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessagesSquare, EyeOff, Eye, Trash2, Reply, Image as ImageIcon } from 'lucide-react';
import { api, qs, timeAgo } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Badge, Empty, Loading, PageHeader, Tabs, useToast } from '../components/ui';

export function CommentsPage() {
  const { accountId, accounts } = useAccounts();
  const [tab, setTab] = useState('recent');
  return (
    <div>
      <PageHeader title="Comments" subtitle="See comments as they come in, reply, hide or delete them." />
      <Tabs tabs={[{ id: 'recent', label: 'Latest comments' }, { id: 'posts', label: 'By post' }]} value={tab} onChange={setTab} />
      {tab === 'recent' ? <Recent accountId={accountId} /> : <ByPost accountId={accountId || accounts[0]?.id} />}
    </div>
  );
}

function CommentActions({ accountId, comment, hidden }: { accountId: string; comment: { id: string; username?: string }; hidden?: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [replying, setReplying] = useState(false);
  const [text, setText] = useState(comment.username ? `@${comment.username} ` : '');
  const done = (msg: string) => {
    toast.ok(msg);
    qc.invalidateQueries({ queryKey: ['comments'] });
    qc.invalidateQueries({ queryKey: ['post-comments'] });
  };
  const reply = useMutation({ mutationFn: () => api.post(`/comments/${comment.id}/reply`, { account_id: accountId, message: text }), onSuccess: () => { setReplying(false); done('Reply posted'); }, onError: (e: Error) => toast.error(e.message) });
  const hide = useMutation({ mutationFn: () => api.post(`/comments/${comment.id}/hide`, { account_id: accountId, hide: !hidden }), onSuccess: () => done(hidden ? 'Comment shown' : 'Comment hidden'), onError: (e: Error) => toast.error(e.message) });
  const del = useMutation({ mutationFn: () => api.del(`/comments/${comment.id}?account_id=${accountId}`), onSuccess: () => done('Comment deleted'), onError: (e: Error) => toast.error(e.message) });
  return (
    <div>
      <div className="flex gap-1">
        <button className="btn-ghost btn-sm" onClick={() => setReplying(!replying)} title="Reply"><Reply size={14} /></button>
        <button className="btn-ghost btn-sm" onClick={() => hide.mutate()} title={hidden ? 'Unhide' : 'Hide'}>{hidden ? <Eye size={14} /> : <EyeOff size={14} />}</button>
        <button className="btn-ghost btn-sm text-bad" onClick={() => confirm('Delete this comment on Instagram?') && del.mutate()} title="Delete"><Trash2 size={14} /></button>
      </div>
      {replying && (
        <form className="flex gap-2 mt-2" onSubmit={(e) => { e.preventDefault(); reply.mutate(); }}>
          <input className="input" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <button className="btn-primary btn-sm" disabled={!text.trim() || reply.isPending}>Reply</button>
        </form>
      )}
    </div>
  );
}

function Recent({ accountId }: { accountId: string }) {
  const q = useQuery({ queryKey: ['comments', accountId], queryFn: () => api.get<any[]>(`/comments${qs({ account_id: accountId, limit: 200 })}`), refetchInterval: 10000 });
  if (q.isLoading) return <Loading />;
  if (!q.data?.length) return <Empty icon={<MessagesSquare size={18} />} title="No comments yet">New comments arrive through webhooks once your Meta app is set up.</Empty>;
  return (
    <div className="card divide-y divide-line">
      {q.data.map((c) => (
        <div key={c.id} className="p-4 flex gap-4 items-start">
          <div className="flex-1 min-w-0">
            <div className="text-sm"><span className="font-medium">@{c.from_username ?? c.from_id}</span> <span className="text-muted text-xs">· {timeAgo(c.created_at)} · on @{c.account_username}</span></div>
            <div className="text-sm mt-0.5 break-words">{c.text}</div>
            <div className="flex gap-1 mt-1.5">
              {c.replied && <Badge tone="green">replied</Badge>}
              {c.dm_sent && <Badge tone="blue">DM sent</Badge>}
              {c.hidden && <Badge tone="amber">hidden</Badge>}
              {c.parent_id && <Badge>reply</Badge>}
            </div>
          </div>
          <CommentActions accountId={c.account_id} comment={{ id: c.id, username: c.from_username }} hidden={c.hidden} />
        </div>
      ))}
    </div>
  );
}

function ByPost({ accountId }: { accountId?: string }) {
  const [mediaId, setMediaId] = useState<string | null>(null);
  const media = useQuery({ queryKey: ['ig-media', accountId, 'comments'], queryFn: () => api.get(`/accounts/${accountId}/media?limit=30`), enabled: !!accountId, retry: false });
  const comments = useQuery({ queryKey: ['post-comments', accountId, mediaId], queryFn: () => api.get(`/accounts/${accountId}/media/${mediaId}/comments?limit=100`), enabled: !!mediaId && !!accountId, retry: false });
  if (!accountId) return <Empty title="No account connected" />;
  if (media.isLoading) return <Loading />;
  if (media.error) return <p className="text-sm text-bad">{(media.error as Error).message}</p>;
  return (
    <div className="grid md:grid-cols-[280px_1fr] gap-4">
      <div className="card p-2 max-h-[70vh] overflow-y-auto">
        {(media.data?.data ?? []).map((m: any) => (
          <button key={m.id} onClick={() => setMediaId(m.id)} className={`w-full flex gap-2 p-2 rounded-lg text-left ${mediaId === m.id ? 'bg-accent-soft' : 'hover:bg-paper'}`}>
            {m.thumbnail_url || m.media_url ? <img src={m.thumbnail_url ?? m.media_url} alt="" className="w-12 h-12 rounded object-cover" /> : <div className="w-12 h-12 rounded bg-line flex items-center justify-center"><ImageIcon size={14} /></div>}
            <div className="min-w-0 text-xs">
              <div className="truncate">{m.caption ?? '(no caption)'}</div>
              <div className="text-muted">💬 {m.comments_count ?? 0} · {timeAgo(m.timestamp)}</div>
            </div>
          </button>
        ))}
      </div>
      <div className="card">
        {!mediaId ? <p className="p-6 text-sm text-muted">Pick a post</p> : comments.isLoading ? <Loading /> : comments.error ? <p className="p-4 text-sm text-bad">{(comments.error as Error).message}</p> : (
          <div className="divide-y divide-line">
            {(comments.data?.data ?? []).map((c: any) => (
              <div key={c.id} className="p-4">
                <div className="flex gap-4 items-start">
                  <div className="flex-1">
                    <div className="text-sm"><span className="font-medium">@{c.username ?? c.from?.username}</span> <span className="text-xs text-muted">{timeAgo(c.timestamp)}</span> {c.hidden && <Badge tone="amber">hidden</Badge>}</div>
                    <div className="text-sm">{c.text}</div>
                  </div>
                  <CommentActions accountId={accountId} comment={{ id: c.id, username: c.username ?? c.from?.username }} hidden={c.hidden} />
                </div>
                {(c.replies?.data ?? []).map((r: any) => (
                  <div key={r.id} className="ml-6 mt-2 text-sm border-l-2 border-line pl-3"><span className="font-medium">@{r.username}</span> {r.text}</div>
                ))}
              </div>
            ))}
            {!comments.data?.data?.length && <p className="p-6 text-sm text-muted">No comments on this post.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
