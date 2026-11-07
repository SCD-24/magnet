import type {
  ConnectionItem,
  ConnectorListItem,
  DisconnectFailureBody,
} from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { ApiError } from '../api';
import { disconnectFailureOf, type ConnectionsApi } from './connectionsApi';
import { CustomConnectorDialog } from './CustomConnectorDialog';
import { STEP_LABELS } from './useConnectorForm';

const INTRO =
  'Remote tool servers your agents can use. Add a custom connector, review its tools, then grant it to agents.';
const LOAD_FAILED = 'Could not load your connections.';

const STATUS_LABELS: Record<ConnectionItem['status'], string> = {
  active: 'Active',
  needs_reconnect: 'Needs reconnecting',
  revoked: 'Revoked',
};

/** Props of ConnectionsPage. */
export interface ConnectionsPageProps {
  api: ConnectionsApi;
  onUnauthorized: () => void;
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
}

type ListState =
  | { phase: 'loading' }
  | { phase: 'error' }
  | { phase: 'ready'; connections: ConnectionItem[]; connectors: ConnectorListItem[] };

/** A remove that stopped part-way: which connection, and the failure body. */
interface RemoveFailure {
  name: string;
  failure: DisconnectFailureBody;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

/** The caller's connections and connectors, with reload (keeps the list) and retry (from scratch). */
function useConnectionsData(api: ConnectionsApi, onUnauthorized: () => void) {
  const [state, setState] = useState<ListState>({ phase: 'loading' });
  const [version, setVersion] = useState(0);
  useLoad(api, version, setState, onUnauthorized);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const retry = useCallback(() => {
    setState({ phase: 'loading' });
    reload();
  }, [reload]);
  return { state, reload, retry };
}

/** Loads both lists on mount and on each new `version`; an expired session signs out. */
function useLoad(
  api: ConnectionsApi,
  version: number,
  setState: (state: ListState) => void,
  onUnauthorized: () => void,
) {
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  useEffect(() => {
    let live = true;
    Promise.all([api.listConnections(), api.listConnectors()]).then(
      ([connections, connectors]) => {
        if (live) setState({ phase: 'ready', connections, connectors });
      },
      (error: unknown) => {
        if (!live) return;
        if (isUnauthorized(error)) expired.current();
        else setState({ phase: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, version, setState]);
}

/** Title row; the title takes focus when the page opens. */
function Header({ onBack }: { onBack?: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Connections
      </h1>
    </header>
  );
}

function ConnectionRow({ item, onRemove }: { item: ConnectionItem; onRemove: () => void }) {
  return (
    <li className="system-card">
      <h3 className="system-card-title">{item.name}</h3>
      <p className="system-description">{item.host}</p>
      <p className="system-description">{`Status: ${STATUS_LABELS[item.status]}`}</p>
      <div className="app-actions">
        <button
          type="button"
          className="button button-sm"
          aria-label={`Remove ${item.name}`}
          onClick={onRemove}
        >
          Remove
        </button>
      </div>
    </li>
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

interface ListsProps {
  connections: ConnectionItem[];
  connectors: ConnectorListItem[];
  onRemove: (item: ConnectionItem) => void;
}

function Lists({ connections, connectors, onRemove }: ListsProps) {
  return (
    <>
      <section aria-labelledby="connections-heading">
        <h2 id="connections-heading">Connections</h2>
        {connections.length === 0 && <p className="system-description">No connections yet.</p>}
        <ul className="connections-list">
          {connections.map((item) => (
            <ConnectionRow key={item.id} item={item} onRemove={() => onRemove(item)} />
          ))}
        </ul>
      </section>
      <section aria-labelledby="connectors-heading">
        <h2 id="connectors-heading">Custom connectors</h2>
        {connectors.length === 0 && <p className="system-description">No custom connectors yet.</p>}
        <ul className="connections-list">
          {connectors.map((item) => (
            <ConnectorRow key={item.id} item={item} />
          ))}
        </ul>
      </section>
    </>
  );
}

function Body({
  state,
  retry,
  onRemove,
}: { state: ListState; retry: () => void } & Pick<ListsProps, 'onRemove'>) {
  if (state.phase === 'loading') return <p role="status">Loading your connections…</p>;
  if (state.phase === 'error') {
    return (
      <div className="files-error" role="alert">
        <p>{LOAD_FAILED}</p>
        <button type="button" className="button" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <Lists connections={state.connections} connectors={state.connectors} onRemove={onRemove} />
  );
}

/**
 * The text of a remove that stopped part-way: the step that failed and the steps already done.
 * @param removal - the connection and the failure body.
 * @returns a sentence safe to show.
 */
export function removeFailureText({ name, failure }: RemoveFailure): string {
  const stopped = `Removing ${name} stopped: could not ${STEP_LABELS[failure.failed_step]}.`;
  const done = failure.completed_steps.map((step) => STEP_LABELS[step]);
  return done.length === 0 ? stopped : `${stopped} Already done: ${done.join(', ')}.`;
}

/** Remove target, partial-failure notice and the delete that records a part-way stop. */
function useRemove(api: ConnectionsApi) {
  const [target, setTarget] = useState<ConnectionItem | null>(null);
  const [failure, setFailure] = useState<RemoveFailure | null>(null);
  const confirm = async (item: ConnectionItem): Promise<void> => {
    setFailure(null);
    try {
      await api.deleteConnection(item.id);
    } catch (error) {
      const body = disconnectFailureOf(error);
      // A part-way stop closes the dialog and is shown on the page with its steps.
      if (!body) throw error;
      setFailure({ name: item.name, failure: body });
    }
  };
  return { target, setTarget, failure, confirm };
}

interface DialogsProps {
  api: ConnectionsApi;
  onUnauthorized: () => void;
  adding: boolean;
  setAdding: (open: boolean) => void;
  remove: ReturnType<typeof useRemove>;
  reload: () => void;
}

function AddSlot({ api, onUnauthorized, adding, setAdding, reload }: DialogsProps) {
  if (!adding) return null;
  const registered = (): void => {
    setAdding(false);
    reload();
  };
  return (
    <CustomConnectorDialog
      api={api}
      onUnauthorized={onUnauthorized}
      onClose={() => setAdding(false)}
      onRegistered={registered}
    />
  );
}

function RemoveSlot({ onUnauthorized, remove, reload }: DialogsProps) {
  const { target } = remove;
  if (!target) return null;
  const removed = (): void => {
    remove.setTarget(null);
    reload();
  };
  return (
    <ConfirmDialog
      title={`Remove ${target.name}?`}
      message="Agents lose the tools of this connection and its stored key is deleted."
      confirmLabel="Remove"
      confirm={() => remove.confirm(target)}
      failedText={`Could not remove ${target.name}. Try again.`}
      onUnauthorized={onUnauthorized}
      onClose={() => remove.setTarget(null)}
      onDone={removed}
    />
  );
}

function Toolbar({ onAdd, failure }: { onAdd: () => void; failure: RemoveFailure | null }) {
  return (
    <>
      <p>
        <button type="button" className="button button-primary" onClick={onAdd}>
          Add a custom connector
        </button>
      </p>
      <p className="system-status" role="alert">
        {failure && removeFailureText(failure)}
      </p>
    </>
  );
}

/**
 * Full-page Connections view: the caller's connections and custom connectors, adding a custom
 * connector, and removing a connection after confirmation.
 * @param props - the connections client, the expiry callback and the back handler.
 * @returns the page.
 */
export function ConnectionsPage({ api, onUnauthorized, onBack }: ConnectionsPageProps) {
  const { state, reload, retry } = useConnectionsData(api, onUnauthorized);
  const [adding, setAdding] = useState(false);
  const remove = useRemove(api);
  const dialogs = { api, onUnauthorized, adding, setAdding, remove, reload };
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={onBack} />
        <p className="system-intro">{INTRO}</p>
        <Toolbar onAdd={() => setAdding(true)} failure={remove.failure} />
        <Body state={state} retry={retry} onRemove={remove.setTarget} />
      </div>
      <AddSlot {...dialogs} />
      <RemoveSlot {...dialogs} />
    </div>
  );
}
