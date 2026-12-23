import { useMemo, useState, type ReactNode } from 'react';
import type { ConnectionItem, ConnectorListItem, ListedConnectorItem } from '@magnet/api-contract';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { SettingsSection } from '../settings/SettingsPage';
import { ChangesNotice } from './ConnectionChanges';
import { ListedApps, ReconnectNotice } from './ListedApps';

const STATUS_LABELS: Record<ConnectionItem['status'], string> = {
  active: 'Active',
  needs_reconnect: 'Needs reconnecting',
  revoked: 'Revoked',
};

type ConnectionFilter = 'all' | 'active' | 'attention' | 'revoked';

function needsAttention(item: ConnectionItem): boolean {
  return item.status === 'needs_reconnect' || item.pending_changes > 0 || item.paused_tools > 0;
}

function canEnableWrite(item: ConnectionItem): boolean {
  return (
    item.auth_kind === 'oauth' &&
    item.status === 'active' &&
    item.mcp_server_id !== null &&
    !item.write_enabled
  );
}

export interface RowActions {
  listed: ListedConnectorItem[];
  busyId: string | null;
  onRemove: (item: ConnectionItem) => void;
  onStart: (listedId: string) => void;
  onEnableWrite: (item: ConnectionItem) => void;
  onReview: (item: ConnectionItem) => void;
}

function ReconnectSlot({ item, listed, busyId, onStart }: RowActions & { item: ConnectionItem }) {
  if (item.status !== 'needs_reconnect') return null;
  const match = listed.find((l) => l.id === item.listed_id);
  const busy = match !== undefined && busyId === match.id;
  return <ReconnectNotice item={item} listed={match} busy={busy} onReconnect={onStart} />;
}

function ConnectionRow(props: RowActions & { item: ConnectionItem }) {
  const { item } = props;
  return (
    <li className="system-card">
      <h3 className="system-card-title">{item.name}</h3>
      <p className="system-description">{item.host}</p>
      <p className="system-description">{`Status: ${STATUS_LABELS[item.status]}`}</p>
      <ChangesNotice item={item} onReview={props.onReview} />
      <ReconnectSlot {...props} />
      <RowButtons {...props} />
    </li>
  );
}

function RowButtons({ item, onRemove, onEnableWrite }: RowActions & { item: ConnectionItem }) {
  return (
    <div className="app-actions">
      {canEnableWrite(item) && (
        <button
          type="button"
          className="button button-sm"
          aria-label={`Turn on writing for ${item.name}`}
          onClick={() => onEnableWrite(item)}
        >
          Turn on writing
        </button>
      )}
      <button
        type="button"
        className="button button-sm"
        aria-label={`Remove ${item.name}`}
        onClick={() => onRemove(item)}
      >
        Remove
      </button>
    </div>
  );
}

function ConnectorRow({ item }: { item: ConnectorListItem }) {
  const count = item.tools.length;
  return (
    <li className="system-card">
      <h3 className="system-card-title">{item.prefix}</h3>
      <p className="system-description">{item.url}</p>
      <p className="system-description">{`${String(count)} tool${count === 1 ? '' : 's'}`}</p>
    </li>
  );
}

export type ConnectedProps = Omit<RowActions, 'listed'> & {
  connections: ConnectionItem[];
  listed: ListedConnectorItem[];
  onAdd?: () => void;
};

function EmptyState({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <p className="system-description">{text}</p>
      {action}
    </div>
  );
}

function AddButton({ label, onAdd }: { label: string; onAdd: () => void }) {
  return (
    <button type="button" className="button" onClick={onAdd}>
      {label}
    </button>
  );
}

function connectionFilters(items: ConnectionItem[]): FilterOption<ConnectionFilter>[] {
  const active = items.filter((i) => i.status === 'active').length;
  const attention = items.filter(needsAttention).length;
  const revoked = items.filter((i) => i.status === 'revoked').length;
  const opts: FilterOption<ConnectionFilter>[] = [
    { id: 'all', label: 'All', count: items.length },
    { id: 'active', label: 'Active', count: active },
  ];
  if (attention > 0) opts.push({ id: 'attention', label: 'Needs attention', count: attention });
  if (revoked > 0) opts.push({ id: 'revoked', label: 'Revoked', count: revoked });
  return opts;
}

function matchesConnection(item: ConnectionItem, query: string, filter: ConnectionFilter): boolean {
  if (filter === 'active' && item.status !== 'active') return false;
  if (filter === 'attention' && !needsAttention(item)) return false;
  if (filter === 'revoked' && item.status !== 'revoked') return false;
  if (!query) return true;
  return `${item.name} ${item.host} ${STATUS_LABELS[item.status]}`.toLowerCase().includes(query);
}

export function ConnectedPanel({ connections, onAdd, ...actions }: ConnectedProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ConnectionFilter>('all');
  const trimmed = query.trim().toLowerCase();
  const visible = useMemo(
    () => connections.filter((item) => matchesConnection(item, trimmed, filter)),
    [connections, trimmed, filter],
  );
  const filtered = trimmed !== '' || filter !== 'all';
  return (
    <>
      <section className="settings-view-section" aria-label="Connections">
        {connections.length > 0 && (
          <SettingsFilterBar
            searchLabel="Search connections"
            searchPlaceholder="Search by name or host…"
            query={query}
            onQueryChange={setQuery}
            filters={connectionFilters(connections)}
            activeFilter={filter}
            onFilterChange={setFilter}
            filterGroupLabel="Filter connections by status"
            summary={
              filtered
                ? `Showing ${visible.length} of ${connections.length} connections`
                : undefined
            }
          />
        )}
        {connections.length === 0 && (
          <EmptyState
            text="Nothing is connected yet."
            action={onAdd && <AddButton label="Add your first connector" onAdd={onAdd} />}
          />
        )}
        {connections.length > 0 && visible.length === 0 && (
          <EmptyState text="No connections match your filter." />
        )}
        {visible.length > 0 && (
          <ul className="connections-list">
            {visible.map((item) => (
              <ConnectionRow key={item.id} item={item} {...actions} />
            ))}
          </ul>
        )}
      </section>
      <ListedApps listed={actions.listed} busyId={actions.busyId} onConnect={actions.onStart} />
    </>
  );
}

export function CustomPanel({
  connectors,
  onAdd,
}: {
  connectors: ConnectorListItem[];
  onAdd?: () => void;
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      trimmed
        ? connectors.filter((item) =>
            `${item.prefix} ${item.url} ${item.tools.map((t) => t.name).join(' ')}`
              .toLowerCase()
              .includes(trimmed),
          )
        : connectors,
    [connectors, trimmed],
  );
  return (
    <SettingsSection title="Custom connectors" headingId="connectors-heading">
      {connectors.length > 0 && (
        <SettingsFilterBar
          searchLabel="Search custom connectors"
          searchPlaceholder="Search by prefix, URL or tool name…"
          query={query}
          onQueryChange={setQuery}
          summary={
            trimmed ? `Showing ${visible.length} of ${connectors.length} connectors` : undefined
          }
        />
      )}
      {connectors.length === 0 && (
        <EmptyState
          text="No custom connectors yet."
          action={onAdd && <AddButton label="Add a custom connector" onAdd={onAdd} />}
        />
      )}
      {connectors.length > 0 && visible.length === 0 && (
        <EmptyState text="No custom connectors match your search." />
      )}
      {visible.length > 0 && (
        <ul className="connections-list">
          {visible.map((item) => (
            <ConnectorRow key={item.id} item={item} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
