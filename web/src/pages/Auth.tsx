import { FormEvent, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { Spinner } from '../components/ui';

function Shell({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div className="min-h-full flex items-center justify-center p-6 bg-paper">
      <div className="w-full max-w-sm">
        <div className="flex items-center gap-2.5 mb-8">
          <div className="w-9 h-9 rounded-[11px] bg-accent flex items-center justify-center text-white font-bold">ig</div>
          <span className="font-semibold text-lg">igauto</span>
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-muted mt-1 mb-6">{subtitle}</p>
        {children}
      </div>
    </div>
  );
}

export function LoginPage({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [params] = useSearchParams();
  const nav = useNavigate();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.auth.login(email, password);
      onDone();
      const next = params.get('next');
      nav(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Log in" subtitle="Manage your Instagram automations.">
      <form onSubmit={submit} className="card p-5 space-y-4">
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input id="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </div>
        <div>
          <label className="label" htmlFor="password">Password</label>
          <input id="password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        {error && <p className="text-sm text-bad">{error}</p>}
        <button className="btn-primary w-full" disabled={busy}>
          {busy && <Spinner />} Log in
        </button>
      </form>
    </Shell>
  );
}

export function SetupPage({ onDone, codeRequired }: { onDone: () => void; codeRequired?: boolean }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.auth.setup(email, password, name, codeRequired ? code : undefined);
      onDone();
      nav('/settings?welcome=1', { replace: true });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Create your owner account" subtitle="This runs once. After this, only you can log in and add team members.">
      <form onSubmit={submit} className="card p-5 space-y-4">
        {codeRequired && (
          <div>
            <label className="label" htmlFor="setup-code">Setup code</label>
            <input id="setup-code" className="input font-mono" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} required />
            <p className="text-xs text-muted mt-1">Shown in the igauto server log. On Hostinger: hPanel → VPS → Docker Manager → igauto → Logs.</p>
          </div>
        )}
        <div>
          <label className="label" htmlFor="name">Name</label>
          <input id="name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input id="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </div>
        <div>
          <label className="label" htmlFor="password">Password (10+ characters)</label>
          <input id="password" className="input" type="password" autoComplete="new-password" minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        {error && <p className="text-sm text-bad">{error}</p>}
        <button className="btn-accent w-full" disabled={busy}>
          {busy && <Spinner />} Create account
        </button>
      </form>
    </Shell>
  );
}
