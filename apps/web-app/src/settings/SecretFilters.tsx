import { useMemo, useState, type ReactNode } from 'react';
import type { SecretStatus, SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { secretAgentName } from '../chat/secretRequests';
import { SettingsFilterBar, type FilterOption } from './SettingsFilterBar';

type SecretFilter = 'all' | SecretStatus;

function secretMatches(row: SecretSummary, query: string, agents: Agent[]): boolean {
  if (!query) return true;
  const agentNames = row.agentIds.map((id) => secretAgentName(agents, id)).join(' ');
  const haystack = [row.name, row.host, row.pathPrefixes.join(' '), agentNames]
    .join(' ')
    .toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}

function secretFilterOptions(rows: SecretSummary[]): FilterOption<SecretFilter>[] {
  const counts: Record<SecretStatus, number> = { set: 0, pending: 0, revoked: 0 };
  for (const row of rows) counts[row.status] += 1;
  return [
    { id: 'all', label: 'All', count: rows.length },
    { id: 'set', label: 'Set', count: counts.set },
    { id: 'pending', label: 'Waiting', count: counts.pending },
    { id: 'revoked', label: 'Revoked', count: counts.revoked },
  ];
}

export interface SecretFilterViewProps {
  rows: SecretSummary[];
  agents: Agent[];
  emptyText: string;
  renderCard: (row: SecretSummary) => ReactNode;
}

export function SecretsHelp() {
  return (
    <details className="settings-view-learn-more secret-section-help">
      <summary>How secret access and routines work</summary>
      <ul>
        <li>
          On the shared computer, checked agents receive a secret only during a command that asks
          for it (up to 10 minutes). Give an agent its own computer for isolated access.
        </li>
        <li>
          <strong>Ask me each time</strong> requires your approval before every command that uses
          the secret.
        </li>
        <li>
          <strong>Allow routines</strong> lets unattended routines use the secret without prompting;
          add path prefixes in Edit routing to restrict which endpoints a routine can reach. An
          agent with its own computer has the secret all the time, and an agent that wakes itself
          later from a chat can still run commands that ask for it, with this on or off, unless
          &quot;Ask me each time&quot; is on.
        </li>
      </ul>
    </details>
  );
}

export function SecretFilterView({ rows, agents, emptyText, renderCard }: SecretFilterViewProps) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<SecretFilter>('all');
  const trimmed = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      rows.filter(
        (row) => (status === 'all' || row.status === status) && secretMatches(row, trimmed, agents),
      ),
    [rows, status, trimmed, agents],
  );
  if (rows.length === 0) return <p className="settings-empty">{emptyText}</p>;
  const filtered = trimmed !== '' || status !== 'all';
  return (
    <>
      <SettingsFilterBar
        searchLabel="Search secrets"
        searchPlaceholder="Search by name, host, path or agent…"
        query={query}
        onQueryChange={setQuery}
        filters={secretFilterOptions(rows)}
        activeFilter={status}
        onFilterChange={setStatus}
        filterGroupLabel="Filter secrets by status"
        summary={filtered ? `Showing ${visible.length} of ${rows.length} secrets` : undefined}
      />
      {visible.length === 0 ? (
        <div className="empty-state">
          <p className="settings-empty">No secrets match your filter.</p>
          <button
            type="button"
            className="button button-sm"
            onClick={() => {
              setQuery('');
              setStatus('all');
            }}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <ul className="secret-cards" aria-label="Secrets">
          {visible.map((row) => renderCard(row))}
        </ul>
      )}
    </>
  );
}
