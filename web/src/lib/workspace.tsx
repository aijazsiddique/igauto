import { ReactNode, createContext, useContext, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, currentWorkspaceId, setCurrentWorkspaceId } from './api';

export interface Me {
  id: string;
  email: string;
  name: string;
  role: string;
  agency: boolean;
  workspace: { id: string; name: string; is_main: boolean; allow_apify: boolean };
  workspaces: { id: string; name: string; is_main: boolean }[];
}

const Ctx = createContext<{ me: Me | null; isOwner: boolean; isClient: boolean; switchTo: (id: string) => void }>({
  me: null,
  isOwner: false,
  isClient: false,
  switchTo: () => {},
});

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/me'), staleTime: 30_000 });
  // Keep the stored choice in line with what the server used (e.g. after a workspace was deleted)
  useEffect(() => {
    if (data?.agency && data.workspace?.id && data.workspace.id !== currentWorkspaceId()) setCurrentWorkspaceId(data.workspace.id);
  }, [data]);
  const switchTo = (id: string) => {
    if (id === data?.workspace.id) return;
    setCurrentWorkspaceId(id);
    localStorage.removeItem('igauto.account');
    qc.clear();
    window.location.assign('/');
  };
  return (
    <Ctx.Provider value={{ me: data ?? null, isOwner: data?.role === 'owner' && !!data?.agency, isClient: !!data && !data.agency, switchTo }}>
      {children}
    </Ctx.Provider>
  );
}

export const useWorkspace = () => useContext(Ctx);
