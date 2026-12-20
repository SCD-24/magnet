import type { ConnectionItem, ConnectorListItem, ListedConnectorItem } from '@magnet/api-contract';
import type { ReactNode } from 'react';
import { SettingsSection } from '../settings/SettingsPage';
import { ChangesNotice } from './ConnectionChanges';
import { ListedApps, ReconnectNotice } from './ListedApps';

const STATUS_LABELS: Record<ConnectionItem['status'], string> = {
  active: 'Active',
  needs_reconnect: 'Needs reconnecting',
  revoked: 'Revoked',
};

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

export function ConnectedPanel({ connections, onAdd, ...actions }: ConnectedProps) {
  return (
    <>
      <section className="settings-view-section" aria-label="Connections">
        {connections.length === 0 && (
          <EmptyState
            text="Nothing is connected yet."
            action={onAdd && <AddButton label="Add your first connector" onAdd={onAdd} />}
          />
        )}
        <ul className="connections-list">
          {connections.map((item) => (
            <ConnectionRow key={item.id} item={item} {...actions} />
          ))}
        </ul>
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
  return (
    <SettingsSection title="Custom connectors" headingId="connectors-heading">
      {connectors.length === 0 && (
        <EmptyState
          text="No custom connectors yet."
          action={onAdd && <AddButton label="Add a custom connector" onAdd={onAdd} />}
        />
      )}
      <ul className="connections-list">
        {connectors.map((item) => (
          <ConnectorRow key={item.id} item={item} />
        ))}
      </ul>
    </SettingsSection>
  );
}
