import { ReactNode, createContext, useCallback, useContext, useEffect, useState } from 'react';
import { X, Loader2, Check, AlertTriangle } from 'lucide-react';

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 mb-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="text-sm text-muted mt-1 max-w-2xl">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Spinner({ className = '' }: { className?: string }) {
  return <Loader2 className={`animate-spin ${className}`} size={16} />;
}

export function Loading() {
  return (
    <div className="flex items-center gap-2 text-muted text-sm p-8">
      <Spinner /> Loading…
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="card p-10 text-center">
      {icon && <div className="mx-auto mb-3 w-10 h-10 rounded-full bg-accent-soft text-accent flex items-center justify-center">{icon}</div>}
      <div className="font-medium">{title}</div>
      {children && <div className="text-sm text-muted mt-1 max-w-md mx-auto">{children}</div>}
    </div>
  );
}

export function Modal({ open, onClose, title, children, wide, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean; footer?: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto" onMouseDown={onClose}>
      <div className={`card shadow-xl w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} my-8`} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={title}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <h2 className="font-semibold">{title}</h2>
          <button className="btn-ghost btn-sm" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="p-5">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-line flex justify-end gap-2 bg-paper/50 rounded-b-xl">{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block mb-4">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted mt-1">{hint}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean }) {
  return (
    <label className={`inline-flex items-center gap-2 select-none ${disabled ? 'opacity-50' : 'cursor-pointer'}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative w-9 h-5 rounded-full transition ${checked ? 'bg-ok' : 'bg-line'}`}
      >
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition ${checked ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
      {label && <span className="text-sm">{label}</span>}
    </label>
  );
}

const TONES: Record<string, string> = {
  green: 'bg-green-50 text-ok',
  red: 'bg-red-50 text-bad',
  amber: 'bg-amber-50 text-warn',
  gray: 'bg-black/5 text-muted',
  accent: 'bg-accent-soft text-accent-2',
  blue: 'bg-blue-50 text-blue-700',
};

export function Badge({ tone = 'gray', children }: { tone?: keyof typeof TONES | string; children: ReactNode }) {
  return <span className={`chip ${TONES[tone] ?? TONES.gray}`}>{children}</span>;
}

export function statusTone(s: string) {
  if (['active', 'sent', 'published', 'done', 'processed', 'received'].includes(s)) return 'green';
  if (['failed', 'token_expired', 'error', 'cancelled', 'disconnected'].includes(s)) return 'red';
  if (['scheduled', 'sending', 'publishing', 'running', 'draft'].includes(s) || s.startsWith('waiting')) return 'amber';
  return 'gray';
}

export function Tabs({ tabs, value, onChange }: { tabs: { id: string; label: string }[]; value: string; onChange: (id: string) => void }) {
  return (
    <div className="flex gap-1 border-b border-line mb-5 overflow-x-auto">
      {tabs.map((t) => (
        <button
          key={t.id}
          onClick={() => onChange(t.id)}
          className={`px-3 py-2 text-sm -mb-px border-b-2 whitespace-nowrap ${value === t.id ? 'border-accent text-ink font-medium' : 'border-transparent text-muted hover:text-ink'}`}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function Avatar({ src, name, size = 32 }: { src?: string | null; name?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  const letter = (name ?? '?').replace(/^@/, '').charAt(0).toUpperCase() || '?';
  if (src && !err) return <img src={src} onError={() => setErr(true)} alt="" className="rounded-full object-cover bg-line shrink-0" style={{ width: size, height: size }} />;
  return (
    <div className="rounded-full bg-gradient-to-br from-accent to-amber-400 text-white flex items-center justify-center font-semibold shrink-0" style={{ width: size, height: size, fontSize: size * 0.42 }}>
      {letter}
    </div>
  );
}

// ---------------- toasts ----------------
type Toast = { id: number; kind: 'ok' | 'error'; text: string };
const ToastCtx = createContext<{ ok: (t: string) => void; error: (t: string) => void }>({ ok: () => {}, error: () => {} });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x, { id, kind, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  const value = { ok: (t: string) => push('ok', t), error: (t: string) => push('error', t) };
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2 max-w-sm" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`card shadow-lg px-4 py-3 text-sm flex items-start gap-2 ${t.kind === 'error' ? 'border-red-200' : ''}`}>
            {t.kind === 'ok' ? <Check size={16} className="text-ok mt-0.5 shrink-0" /> : <AlertTriangle size={16} className="text-bad mt-0.5 shrink-0" />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);

export function CopyField({ value, secret }: { value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [show, setShow] = useState(!secret);
  return (
    <div className="flex gap-2">
      <input readOnly className="input font-mono text-xs" value={show ? value : '•'.repeat(Math.min(value.length, 32))} onFocus={(e) => e.target.select()} />
      {secret && (
        <button type="button" className="btn-outline btn-sm" onClick={() => setShow(!show)}>
          {show ? 'Hide' : 'Show'}
        </button>
      )}
      <button
        type="button"
        className="btn-outline btn-sm"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
          } catch {}
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

export function TagInput({ value, onChange, placeholder, suggestions = [] }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; suggestions?: string[] }) {
  const [text, setText] = useState('');
  const add = (t: string) => {
    const v = t.trim();
    if (v && !value.includes(v)) onChange([...value, v]);
    setText('');
  };
  const listId = 'tagsugg-' + (placeholder ?? '').replace(/\W/g, '');
  return (
    <div className="input flex flex-wrap gap-1.5 items-center min-h-[38px] py-1.5">
      {value.map((t) => (
        <span key={t} className="chip bg-accent-soft text-accent-2">
          {t}
          <button type="button" onClick={() => onChange(value.filter((x) => x !== t))} aria-label={`Remove ${t}`}>
            <X size={11} />
          </button>
        </span>
      ))}
      <input
        list={suggestions.length ? listId : undefined}
        className="flex-1 min-w-[80px] outline-none text-sm bg-transparent"
        value={text}
        placeholder={value.length ? '' : placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            add(text);
          } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => text && add(text)}
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
    </div>
  );
}
