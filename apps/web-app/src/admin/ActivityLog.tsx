import type { AccountDecision, AdminApi } from './adminApi';
import type { ActivityState } from './activityState';
import { useActivity } from './useActivity';

/** Props of ActivityLog. */
export interface ActivityLogProps {
  api: AdminApi;
  onUnauthorized: () => void;
}

const DATE_FORMAT: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};

function name(party: { username: string; deleted: boolean }): string {
  return party.deleted ? 'Deleted user' : party.username;
}

function DecisionRow({ d }: { d: AccountDecision }) {
  const when = new Date(d.decidedAt);
  return (
    <tr>
      <td>
        <time dateTime={d.decidedAt}>{when.toLocaleString('en-GB', DATE_FORMAT)}</time>
      </td>
      <td>{name(d.admin)}</td>
      <td>{d.decision === 'approved' ? 'Approved' : 'Rejected'}</td>
      <td>{name(d.person)}</td>
    </tr>
  );
}

function DecisionTable({ s }: { s: ActivityState }) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard users must be able to scroll the wide table
    <div className="activity-scroll" tabIndex={0} role="region" aria-label="Admin decisions list">
      <table className="activity-table" aria-busy={s.loading}>
        <caption className="visually-hidden">Admin decisions</caption>
        <thead>
          <tr>
            {['When', 'Admin', 'Decision', 'Person'].map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {s.rows.map((d) => (
            <DecisionRow key={d.id} d={d} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ActivityStatus({ s }: { s: ActivityState }) {
  return (
    <>
      <p aria-live="polite" data-testid="activity-live" className="visually-hidden">
        {s.announce}
      </p>
      {s.loading && s.rows.length === 0 && <p>Loading decisions…</p>}
      {s.error !== '' && <p role="alert">{s.error}</p>}
      {s.error !== '' && !s.forbidden && (
        <button type="button" className="button button-sm" onClick={s.retry}>
          Retry
        </button>
      )}
      {s.empty && <p>No decisions yet.</p>}
    </>
  );
}

/**
 * Read-only Activity section: who approved or rejected sign-ups, newest first, with Show older.
 * Its failures stay inside this section so People is never hidden.
 * @param props - the admin client and the sign-out handler.
 * @returns the section.
 */
export function ActivityLog({ api, onUnauthorized }: ActivityLogProps) {
  const s = useActivity(api, onUnauthorized);
  return (
    <section
      aria-labelledby="activity-title"
      className="settings-view-section"
      data-testid="activity"
    >
      <h2 id="activity-title">Activity</h2>
      <ActivityStatus s={s} />
      {s.rows.length > 0 && <DecisionTable s={s} />}
      {s.more && !s.loading && (
        <button type="button" className="button" onClick={s.showOlder}>
          Show older
        </button>
      )}
    </section>
  );
}
