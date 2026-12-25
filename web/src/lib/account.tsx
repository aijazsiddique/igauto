import { ReactNode, createContext, useContext, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export interface Account {
  id: string;
  ig_id: string;
  username: string;
  name: string | null;
  profile_picture_url: string | null;
  followers_count: number | null;
  media_count: number | null;
  status: string;
  status_message: string | null;
  webhook_subscribed: boolean;
  automation_enabled: boolean;
  token_expires_at: string | null;
  api_host?: 'instagram' | 'facebook';
  brand_notes?: string;
  scopes: string[];
  last_synced_at: string | null;
  created_at: string;
}

const Ctx = createContext<{ accounts: Account[]; accountId: string; setAccountId: (id: string) => void; current: Account | null; loading: boolean }>({
  accounts: [],
  accountId: '',
  setAccountId: () => {},
  current: null,
  loading: true,
});

export function AccountProvider({ children }: { children: ReactNode }) {
  const { data, isLoading } = useQuery({ queryKey: ['accounts'], queryFn: () => api.get<Account[]>('/accounts') });
  const [accountId, setId] = useState(() => localStorage.getItem('igauto.account') ?? '');
  const accounts = data ?? [];
  useEffect(() => {
    if (accountId && data && !data.some((a) => a.id === accountId)) setId('');
  }, [data, accountId]);
  const setAccountId = (id: string) => {
    localStorage.setItem('igauto.account', id);
    setId(id);
  };
  const current = accounts.find((a) => a.id === accountId) ?? null;
  return <Ctx.Provider value={{ accounts, accountId, setAccountId, current, loading: isLoading }}>{children}</Ctx.Provider>;
}

export const useAccounts = () => useContext(Ctx);
