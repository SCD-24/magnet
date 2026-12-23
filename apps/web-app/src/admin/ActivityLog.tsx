import { useState } from 'react';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import type { AccountDecision, AdminApi } from './adminApi';
import type { ActivityState } from './activityState';
import { useActivity } from './useActivity';

export interface ActivityLogProps {
  api: AdminApi;
  onUnauthorized: () => void;
}

type DecisionFilter = 'all' | 'approved' | 'rejected';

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

function filterDecisions(
  rows: AccountDecision[],
  query: string,
  decision: DecisionFilter,
): AccountDecision[] {
  const trimmed = query.trim().toLowerCase();
  return rows.filter((d) => {
    if (decision !== 'all' && d.decision !== decision) return false;
    if (!trimmed) return true;
    return `${name(d.admin)} ${name(d.person)} ${d.decision}`.toLowerCase().includes(trimmed);
  });
}

function DecisionTable({ s, rows }: { s: ActivityState; rows: AccountDecision[] }) {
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
          {rows.map((d) => (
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

function decisionFilters(rows: AccountDecision[]): FilterOption<DecisionFilter>[] {
  const approved = rows.filter((r) => r.decision === 'approved').length;
  return [
    { id: 'all', label: 'All', count: rows.length },
    { id: 'approved', label: 'Approved', count: approved },
    { id: 'rejected', label: 'Rejected', count: rows.length - approved },
  ];
}

export function ActivityLog({ api, onUnauthorized }: ActivityLogProps) {
  const s = useActivity(api, onUnauthorized);
  const [query, setQuery] = useState('');
  const [decision, setDecision] = useState<DecisionFilter>('all');
  const visible = filterDecisions(s.rows, query, decision);
  const filtered = query.trim() !== '' || decision !== 'all';
  return (
    <section
      aria-labelledby="activity-title"
      className="settings-view-section"
      data-testid="activity"
    >
      <h2 id="activity-title">Activity</h2>
      <ActivityStatus s={s} />
      {s.rows.length > 0 && (
        <>
          <SettingsFilterBar
            searchLabel="Search activity"
            searchPlaceholder="Search by admin or person…"
            query={query}
            onQueryChange={setQuery}
            filters={decisionFilters(s.rows)}
            activeFilter={decision}
            onFilterChange={setDecision}
            filterGroupLabel="Filter decisions"
            summary={filtered ? `Showing ${visible.length} of ${s.rows.length}` : undefined}
          />
          {visible.length === 0 ? (
            <p className="settings-empty">No decisions match your filter.</p>
          ) : (
            <DecisionTable s={s} rows={visible} />
          )}
        </>
      )}
      {s.more && !s.loading && (
        <button type="button" className="button" onClick={s.showOlder}>
          Show older
        </button>
      )}
    </section>
  );
}
