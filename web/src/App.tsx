import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './lib/api';
import { AccountProvider } from './lib/account';
import { Layout } from './components/Layout';
import { Loading } from './components/ui';
import { LoginPage, SetupPage } from './pages/Auth';
import { DashboardPage } from './pages/Dashboard';
import { AccountsPage } from './pages/Accounts';
import { InboxPage } from './pages/Inbox';
import { ContactsPage } from './pages/Contacts';
import { AutomationsPage } from './pages/Automations';
import { FlowsPage } from './pages/Flows';
import { FlowEditorPage } from './pages/FlowEditor';
import { BroadcastsPage } from './pages/Broadcasts';
import { PostsPage } from './pages/Posts';
import { CommentsPage } from './pages/Comments';
import { AnalyticsPage } from './pages/Analytics';
import { PostInsightsPage } from './pages/PostInsights';
import { SettingsPage } from './pages/Settings';
import { CompetitorsPage } from './pages/Competitors';
import { AiAssistantPage } from './pages/AiAssistant';
import { ScriptsPage } from './pages/Scripts';
import { SalesPage } from './pages/Sales';
import { GiveawaysPage } from './pages/Giveaways';
import { AbTestsPage } from './pages/AbTests';
import { PinterestPage } from './pages/Pinterest';
import { TikTokPage } from './pages/TikTok';
import { YouTubePage } from './pages/YouTube';
import { WorkspaceProvider } from './lib/workspace';

export function App() {
  const qc = useQueryClient();
  const loc = useLocation();
  const { data, isLoading, refetch } = useQuery({ queryKey: ['auth'], queryFn: api.auth.status, staleTime: 60_000 });

  useEffect(() => {
    const h = () => refetch();
    window.addEventListener('igauto:unauthorized', h);
    return () => window.removeEventListener('igauto:unauthorized', h);
  }, [refetch]);

  if (isLoading || !data) return <Loading />;
  if (data.setup_required) {
    return (
      <Routes>
        <Route path="/setup" element={<SetupPage codeRequired={data.setup_code_required} onDone={() => qc.invalidateQueries()} />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }
  if (!data.user) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage onDone={() => qc.invalidateQueries()} />} />
        <Route path="*" element={<Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />} />
      </Routes>
    );
  }
  return (
    <WorkspaceProvider>
    <AccountProvider>
      <Layout user={data.user}>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/accounts" element={<AccountsPage />} />
          <Route path="/inbox" element={<InboxPage />} />
          <Route path="/inbox/:contactId" element={<InboxPage />} />
          <Route path="/contacts" element={<ContactsPage />} />
          <Route path="/automations" element={<AutomationsPage />} />
          <Route path="/ab-tests" element={<AbTestsPage />} />
          <Route path="/ab-tests/:id" element={<AbTestsPage />} />
          <Route path="/flows" element={<FlowsPage />} />
          <Route path="/flows/:id" element={<FlowEditorPage />} />
          <Route path="/broadcasts" element={<BroadcastsPage />} />
          <Route path="/posts" element={<PostsPage />} />
          <Route path="/comments" element={<CommentsPage />} />
          <Route path="/analytics" element={<AnalyticsPage />} />
          <Route path="/post-insights" element={<PostInsightsPage />} />
          <Route path="/competitors" element={<CompetitorsPage />} />
          <Route path="/tiktok" element={<TikTokPage />} />
          <Route path="/youtube" element={<YouTubePage />} />
          <Route path="/scripts" element={<ScriptsPage />} />
          <Route path="/pinterest" element={<PinterestPage />} />
          <Route path="/ai" element={<AiAssistantPage />} />
          <Route path="/sales" element={<SalesPage />} />
          <Route path="/giveaways" element={<GiveawaysPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="/setup" element={<Navigate to="/" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Layout>
    </AccountProvider>
    </WorkspaceProvider>
  );
}
