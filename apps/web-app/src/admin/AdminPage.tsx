import { useCallback, useState } from 'react';
import { SettingsPage } from '../settings/SettingsPage';
import type { AdminApi } from './adminApi';
import { ActivityLog } from './ActivityLog';
import { FeedbackList } from './FeedbackList';
import { PendingSignups } from './PendingSignups';

export interface AdminPageProps {
  api: AdminApi;
  isAdmin: boolean;
  onUnauthorized: () => void;
}

function ForbiddenPage() {
  return (
    <SettingsPage
      width="list"
      title="403 Forbidden"
      description="Admin tools are only available to administrators."
    >
      <p role="alert">You do not have permission to view this page.</p>
    </SettingsPage>
  );
}

export function AdminPage({ api, isAdmin, onUnauthorized }: AdminPageProps) {
  const [forbidden, setForbidden] = useState(false);
  const onForbidden = useCallback(() => setForbidden(true), []);
  if (!isAdmin || forbidden) return <ForbiddenPage />;
  return (
    <SettingsPage
      width="list"
      title="People"
      description="Approve or reject people who ask to sign up. Admins are set in the server configuration."
    >
      <PendingSignups api={api} onUnauthorized={onUnauthorized} onForbidden={onForbidden} />
      <ActivityLog api={api} onUnauthorized={onUnauthorized} />
      <FeedbackList api={api} onUnauthorized={onUnauthorized} onForbidden={onForbidden} />
    </SettingsPage>
  );
}
