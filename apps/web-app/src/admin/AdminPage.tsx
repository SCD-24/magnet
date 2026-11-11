import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminApi } from './adminApi';
import { PendingSignups } from './PendingSignups';

/** Props of AdminPage. */
export interface AdminPageProps {
  api: AdminApi;
  /** False for non-admins: the page then shows the 403 notice without calling the API. */
  isAdmin: boolean;
  onUnauthorized: () => void;
  onBack?: () => void;
}

function Header({ title, onBack }: { title: string; onBack?: () => void }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={ref} tabIndex={-1} className="files-title">
        {title}
      </h1>
    </header>
  );
}

/**
 * Full-page Admin view; non-admins (or a 403 from the API) get a 403 page.
 * @param props - the admin client, admin flag and handlers.
 * @returns the page.
 */
export function AdminPage({ api, isAdmin, onUnauthorized, onBack }: AdminPageProps) {
  const [forbidden, setForbidden] = useState(false);
  const onForbidden = useCallback(() => setForbidden(true), []);
  if (!isAdmin || forbidden) {
    return (
      <div className="files-view system-view">
        <div className="system-column">
          <Header title="403 Forbidden" onBack={onBack} />
          <p role="alert">You do not have permission to view this page.</p>
        </div>
      </div>
    );
  }
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header title="Admin" onBack={onBack} />
        <PendingSignups api={api} onUnauthorized={onUnauthorized} onForbidden={onForbidden} />
      </div>
    </div>
  );
}
