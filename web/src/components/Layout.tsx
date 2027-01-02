import { ReactNode, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  SquarePlay,
  LayoutDashboard, Users2, MessageCircle, Zap, GitBranch, Megaphone, CalendarClock, MessagesSquare, BarChart3, TrendingUp, Settings, AtSign, LogOut, Menu, X, Binoculars,
  Bot, Clapperboard, ShoppingBag, Gift, Building2, FlaskConical, Pin, Music2,
} from 'lucide-react';
import { useWorkspace } from '../lib/workspace';
import { api } from '../lib/api';
import { useAccounts } from '../lib/account';
import { Avatar } from './ui';

const NAV = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
  { to: '/inbox', label: 'Inbox', icon: MessageCircle },
  { to: '/automations', label: 'Automations', icon: Zap },
  { to: '/flows', label: 'Flows', icon: GitBranch },
  { to: '/ab-tests', label: 'A/B tests', icon: FlaskConical },
  { to: '/ai', label: 'AI assistant', icon: Bot },
  { to: '/sales', label: 'Sales', icon: ShoppingBag },
  { to: '/giveaways', label: 'Giveaways', icon: Gift },
  { to: '/contacts', label: 'Contacts', icon: Users2 },
  { to: '/broadcasts', label: 'Broadcasts', icon: Megaphone },
  { to: '/comments', label: 'Comments', icon: MessagesSquare },
  { to: '/posts', label: 'Publishing', icon: CalendarClock },
  { to: '/analytics', label: 'Analytics', icon: BarChart3 },
  { to: '/post-insights', label: 'Post insights', icon: TrendingUp },
  { to: '/competitors', label: 'Competitors', icon: Binoculars },
  { to: '/scripts', label: 'Reel scripts', icon: Clapperboard },
  { to: '/pinterest', label: 'Pinterest', icon: Pin },
  { to: '/tiktok', label: 'TikTok', icon: Music2 },
  { to: '/youtube', label: 'YouTube', icon: SquarePlay },
  { to: '/accounts', label: 'Accounts', icon: AtSign },
  { to: '/settings', label: 'Settings', icon: Settings },
];

export function Layout({ user, children }: { user: { email: string; name: string }; children: ReactNode }) {
  const { accounts, accountId, setAccountId } = useAccounts();
  const { me, switchTo } = useWorkspace();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  const fullBleed = loc.pathname.startsWith('/flows/') || loc.pathname.startsWith('/inbox');

  const sidebar = (
    <aside className="w-60 shrink-0 bg-ink text-white/80 flex flex-col h-full">
      <div className="px-5 py-5 flex items-center gap-2.5">
        <div className="w-8 h-8 rounded-[10px] bg-accent flex items-center justify-center text-white font-bold">ig</div>
        <div>
          <div className="text-white font-semibold leading-tight">igauto</div>
          <div className="text-[11px] text-white/45 leading-tight">Instagram automation</div>
        </div>
      </div>
      {me && (me.agency ? me.workspaces.length > 1 : true) && (
        <div className="px-3 mb-2">
          <label className="text-[10px] uppercase tracking-wide text-white/40 flex items-center gap-1 mb-1" htmlFor="ws"><Building2 size={11} /> Workspace</label>
          {me.agency ? (
            <select
              id="ws"
              className="w-full rounded-lg bg-white/10 border border-white/10 text-white text-sm px-2.5 py-2 outline-none"
              value={me.workspace.id}
              onChange={(e) => switchTo(e.target.value)}
            >
              {me.workspaces.map((w) => (
                <option key={w.id} value={w.id} className="text-ink">{w.name}{w.is_main ? ' (main)' : ''}</option>
              ))}
            </select>
          ) : (
            <div id="ws" className="rounded-lg bg-white/10 border border-white/10 text-white text-sm px-2.5 py-2 truncate">{me.workspace.name}</div>
          )}
        </div>
      )}
      <div className="px-3 mb-3">
        <label className="sr-only" htmlFor="acct">Instagram account</label>
        <select
          id="acct"
          className="w-full rounded-lg bg-white/10 border border-white/10 text-white text-sm px-2.5 py-2 outline-none"
          value={accountId}
          onChange={(e) => {
            setAccountId(e.target.value);
            qc.invalidateQueries();
          }}
        >
          <option value="" className="text-ink">All accounts</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id} className="text-ink">
              @{a.username}
            </option>
          ))}
        </select>
      </div>
      <nav className="flex-1 overflow-y-auto px-2 space-y-0.5">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            onClick={() => setOpen(false)}
            className={({ isActive }) =>
              `flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition ${isActive ? 'bg-white/12 text-white' : 'hover:bg-white/6 hover:text-white'}`
            }
          >
            <n.icon size={17} strokeWidth={1.8} />
            {n.label}
          </NavLink>
        ))}
      </nav>
      <div className="p-3 border-t border-white/10 flex items-center gap-2.5">
        <Avatar name={user.name || user.email} size={30} />
        <div className="min-w-0 flex-1">
          <div className="text-sm text-white truncate">{user.name || 'Owner'}</div>
          <div className="text-[11px] text-white/45 truncate">{user.email}</div>
        </div>
        <button
          title="Log out"
          className="p-1.5 rounded-md hover:bg-white/10"
          onClick={async () => {
            await api.auth.logout();
            qc.clear();
            window.location.href = '/login';
          }}
        >
          <LogOut size={16} />
        </button>
      </div>
    </aside>
  );

  return (
    <div className="h-full flex">
      <div className="hidden lg:block h-full">{sidebar}</div>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          {sidebar}
          <div className="flex-1 bg-black/40" onClick={() => setOpen(false)} />
        </div>
      )}
      <main className="flex-1 min-w-0 h-full overflow-y-auto">
        <div className="lg:hidden flex items-center gap-2 px-4 py-3 border-b border-line bg-white sticky top-0 z-30">
          <button className="btn-ghost btn-sm" onClick={() => setOpen(!open)} aria-label="Menu">
            {open ? <X size={18} /> : <Menu size={18} />}
          </button>
          <span className="font-semibold">igauto</span>
        </div>
        {fullBleed ? children : <div className="max-w-6xl mx-auto px-5 py-8">{children}</div>}
      </main>
    </div>
  );
}
