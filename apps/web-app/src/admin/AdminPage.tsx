import { useCallback, useState } from 'react';
import { SettingsPage } from '../settings/SettingsPage';
import type { AdminApi } from './adminApi';
import { ActivityLog } from './ActivityLog';
import { FeedbackList } from './FeedbackList';
import { PendingSignups } from './PendingSignups';

/** Props of AdminPage. */
export interface AdminPageProps {
  api: AdminApi;
  /** False for non-admins: the page then shows the 403 notice without calling the API. */
  isAdmin: boolean;
  onUnauthorized: () => void;
}

/** The 403 page shown to non-admins and after a 403 from the API. */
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

/**
 * Full-page Admin view; non-admins (or a 403 from the API) get a 403 page.
 * @param props - the admin client, admin flag and handlers.
 * @returns the page.
 */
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
