import { AdminShell } from '@/components/layout/AdminShell';
import { DashboardPage } from '@/pages/DashboardPage';
import { RecordsPage } from '@/pages/RecordsPage';
import { SettingsPage } from '@/pages/SettingsPage';
import { RouterProvider, useRoute } from '@/router';

function AdminContent() {
  const { route } = useRoute();
  if (route === '/records') return <RecordsPage />;
  if (route === '/settings') return <SettingsPage />;
  return <DashboardPage />;
}

const SITE_TITLE = '{{projectTitle}}';

export default function App() {
  return (
    <RouterProvider>
      <AdminShell title={SITE_TITLE}>
        <AdminContent />
      </AdminShell>
    </RouterProvider>
  );
}
