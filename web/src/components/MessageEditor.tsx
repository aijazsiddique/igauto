import { useRef, useState } from 'react';
import { Image, Link2, MousePointerClick, Plus, Trash2, Upload, MessageSquareReply, LayoutGrid } from 'lucide-react';
import { api, uid } from '../lib/api';
import { Spinner, useToast } from './ui';

export interface Btn { id: string; title: string; type: 'url' | 'postback'; url?: string }
export interface Card { id?: string; title: string; subtitle?: string; image_url?: string; url?: string; buttons?: Btn[] }
export interface MessageData {
  text?: string;
  buttons?: Btn[];
  quick_replies?: { id: string; title: string }[];
  media?: { type: 'image' | 'video' | 'audio' | 'file'; url: string }[];
  cards?: Card[];
}

const VARS = ['{{first_name}}', '{{username}}', '{{name}}'];

export function UploadButton({ onUploaded, accept = 'image/*,video/*,audio/*,application/pdf', label = 'Upload' }: { onUploaded: (url: string, mime: string) => void; accept?: string; label?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <>
      <input
        ref={ref}
        type="file"
        accept={accept}
        className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          setBusy(true);
          try {
            const r = await api.upload<{ url: string; mime: string }>(f);
            onUploaded(r.url, r.mime);
          } catch (err: any) {
            toast.error(err.message);
          } finally {
            setBusy(false);
            e.target.value = '';
          }
        }}
      />
      <button type="button" className="btn-outline btn-sm" onClick={() => ref.current?.click()} disabled={busy}>
        {busy ? <Spinner /> : <Upload size={13} />} {label}
      </button>
    </>
  );
}

function ButtonsEditor({ buttons, onChange, allowPostback, max = 3 }: { buttons: Btn[]; onChange: (b: Btn[]) => void; allowPostback: boolean; max?: number }) {
  return (
    <div className="space-y-2">
      {buttons.map((b, i) => (
        <div key={b.id} className="flex gap-2 items-start">
          <select
            className="input w-28 shrink-0"
            value={b.type}
            onChange={(e) => onChange(buttons.map((x, j) => (j === i ? { ...x, type: e.target.value as Btn['type'] } : x)))}
            aria-label="Button type"
          >
            <option value="url">Link</option>
            {allowPostback && <option value="postback">Next step</option>}
          </select>
          <input className="input" placeholder="Button title (max 20)" maxLength={20} value={b.title} onChange={(e) => onChange(buttons.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
          {b.type === 'url' && (
            <input className="input" placeholder="https://…" value={b.url ?? ''} onChange={(e) => onChange(buttons.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} />
          )}
          <button type="button" className="btn-ghost btn-sm mt-1" onClick={() => onChange(buttons.filter((_, j) => j !== i))} aria-label="Remove button">
            <Trash2 size={14} />
          </button>
        </div>
      ))}
      {buttons.length < max && (
        <button type="button" className="btn-ghost btn-sm text-accent-2" onClick={() => onChange([...buttons, { id: uid('b'), title: '', type: allowPostback ? 'postback' : 'url' }])}>
          <Plus size={13} /> Add button
        </button>
      )}
    </div>
  );
}

/** Editor for MessageData. allowPostback: postback buttons + quick replies (flows only). */
export function MessageEditor({ value, onChange, allowPostback = false, compact = false }: { value: MessageData; onChange: (v: MessageData) => void; allowPostback?: boolean; compact?: boolean }) {
  const set = (patch: Partial<MessageData>) => onChange({ ...value, ...patch });
  const textRef = useRef<HTMLTextAreaElement>(null);
  const bytes = new TextEncoder().encode(value.text ?? '').length;
  const insertVar = (v: string) => {
    const el = textRef.current;
    const t = value.text ?? '';
    if (!el) return set({ text: t + v });
    const s = el.selectionStart ?? t.length;
    set({ text: t.slice(0, s) + v + t.slice(el.selectionEnd ?? s) });
  };
  return (
    <div className="space-y-4">
      {/* media */}
      {(value.media ?? []).length > 0 && (
        <div className="space-y-2">
          {(value.media ?? []).map((m, i) => (
            <div key={i} className="flex gap-2 items-center">
              <select className="input w-24 shrink-0" value={m.type} onChange={(e) => set({ media: value.media!.map((x, j) => (j === i ? { ...x, type: e.target.value as any } : x)) })} aria-label="Media type">
                <option value="image">Image</option>
                <option value="video">Video</option>
                <option value="audio">Audio</option>
                <option value="file">PDF</option>
              </select>
              <input className="input" placeholder="https://… public URL" value={m.url} onChange={(e) => set({ media: value.media!.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)) })} />
              <UploadButton label="" onUploaded={(url, mime) => set({ media: value.media!.map((x, j) => (j === i ? { url, type: mime.startsWith('image') ? 'image' : mime.startsWith('video') ? 'video' : mime.startsWith('audio') ? 'audio' : 'file' } : x)) })} />
              <button type="button" className="btn-ghost btn-sm" onClick={() => set({ media: value.media!.filter((_, j) => j !== i) })} aria-label="Remove media">
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="label mb-0">Text</span>
          <div className="flex gap-1">
            {VARS.map((v) => (
              <button key={v} type="button" className="chip bg-black/5 text-muted hover:bg-black/10" onClick={() => insertVar(v)}>
                {v.replace(/[{}]/g, '')}
              </button>
            ))}
          </div>
        </div>
        <textarea ref={textRef} className="input min-h-[90px]" rows={compact ? 3 : 4} value={value.text ?? ''} onChange={(e) => set({ text: e.target.value })} placeholder="Hey {{first_name}}! Here's the link you asked for…" />
        <div className={`text-[11px] mt-1 ${bytes > 1000 ? 'text-bad' : 'text-muted'}`}>{bytes}/1000 bytes · use {'{{first_name|friend}}'} for a fallback</div>
      </div>

      <div>
        <span className="label">Buttons {allowPostback ? '(up to 3, link or next step)' : '(up to 3 links)'}</span>
        <ButtonsEditor buttons={value.buttons ?? []} onChange={(b) => set({ buttons: b })} allowPostback={allowPostback} />
      </div>

      {allowPostback && !(value.buttons ?? []).length && (
        <div>
          <span className="label">Quick replies (up to 13, shown as chips)</span>
          <div className="flex flex-wrap gap-2">
            {(value.quick_replies ?? []).map((q, i) => (
              <div key={q.id} className="flex items-center gap-1">
                <input className="input w-36" maxLength={20} value={q.title} placeholder="Reply" onChange={(e) => set({ quick_replies: value.quick_replies!.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
                <button type="button" className="btn-ghost btn-sm" onClick={() => set({ quick_replies: value.quick_replies!.filter((_, j) => j !== i) })} aria-label="Remove quick reply">
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            {(value.quick_replies ?? []).length < 13 && (
              <button type="button" className="btn-ghost btn-sm text-accent-2" onClick={() => set({ quick_replies: [...(value.quick_replies ?? []), { id: uid('q'), title: '' }] })}>
                <MessageSquareReply size={13} /> Add quick reply
              </button>
            )}
          </div>
        </div>
      )}

      {(value.cards ?? []).length > 0 && (
        <div className="space-y-3">
          <span className="label">Cards (carousel)</span>
          {(value.cards ?? []).map((c, i) => {
            const upd = (p: Partial<Card>) => set({ cards: value.cards!.map((x, j) => (j === i ? { ...x, ...p } : x)) });
            return (
              <div key={c.id ?? i} className="border border-line rounded-lg p-3 space-y-2 bg-paper/40">
                <div className="flex gap-2">
                  <input className="input" placeholder="Title" maxLength={80} value={c.title} onChange={(e) => upd({ title: e.target.value })} />
                  <button type="button" className="btn-ghost btn-sm" onClick={() => set({ cards: value.cards!.filter((_, j) => j !== i) })} aria-label="Remove card">
                    <Trash2 size={14} />
                  </button>
                </div>
                <input className="input" placeholder="Subtitle" maxLength={80} value={c.subtitle ?? ''} onChange={(e) => upd({ subtitle: e.target.value })} />
                <div className="flex gap-2">
                  <input className="input" placeholder="Image URL" value={c.image_url ?? ''} onChange={(e) => upd({ image_url: e.target.value })} />
                  <UploadButton accept="image/*" label="" onUploaded={(url) => upd({ image_url: url })} />
                </div>
                <input className="input" placeholder="Open this link when the card is tapped (optional)" value={c.url ?? ''} onChange={(e) => upd({ url: e.target.value })} />
                <ButtonsEditor buttons={c.buttons ?? []} onChange={(b) => upd({ buttons: b })} allowPostback={allowPostback} />
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap gap-2 pt-1 border-t border-line/70">
        <button type="button" className="btn-ghost btn-sm" onClick={() => set({ media: [...(value.media ?? []), { type: 'image', url: '' }] })}>
          <Image size={13} /> Add media
        </button>
        <button type="button" className="btn-ghost btn-sm" onClick={() => set({ cards: [...(value.cards ?? []), { id: uid('c'), title: '' }] })}>
          <LayoutGrid size={13} /> Add card
        </button>
        <span className="text-[11px] text-muted self-center ml-auto flex items-center gap-1">
          {allowPostback ? <MousePointerClick size={12} /> : <Link2 size={12} />}
          {allowPostback ? 'Connect "Next step" buttons on the canvas' : 'For next-step buttons, use a flow'}
        </span>
      </div>
    </div>
  );
}

export function messagePreview(m?: MessageData | null): string {
  if (!m) return '';
  const parts: string[] = [];
  if (m.media?.length) parts.push(`[${m.media.length} media]`);
  if (m.cards?.length) parts.push(`[${m.cards.length} cards]`);
  if (m.text) parts.push(m.text);
  return parts.join(' ');
}

/** Strip empty items before saving */
export function cleanMessage(m: MessageData): MessageData {
  const out: MessageData = {};
  if (m.text?.trim()) out.text = m.text;
  const btn = (b: Btn) => b.title.trim() && (b.type === 'postback' || (b.url ?? '').trim());
  if (m.buttons?.filter(btn).length) out.buttons = m.buttons.filter(btn);
  if (m.quick_replies?.filter((q) => q.title.trim()).length) out.quick_replies = m.quick_replies.filter((q) => q.title.trim());
  if (m.media?.filter((x) => x.url.trim()).length) out.media = m.media.filter((x) => x.url.trim());
  if (m.cards?.filter((c) => c.title.trim()).length) {
    out.cards = m.cards.filter((c) => c.title.trim()).map((c) => {
      const cc: Card = { id: c.id, title: c.title };
      if (c.subtitle?.trim()) cc.subtitle = c.subtitle;
      if (c.image_url?.trim()) cc.image_url = c.image_url;
      if (c.url?.trim()) cc.url = c.url;
      if (c.buttons?.filter(btn).length) cc.buttons = c.buttons.filter(btn);
      return cc;
    });
  }
  return out;
}
