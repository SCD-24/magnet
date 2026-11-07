import type {
  ConnectionItem,
  ConnectorListItem,
  DisconnectFailureBody,
  ListedConnectorItem,
} from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { ApiError } from '../api';
import { disconnectFailureOf, type ConnectionsApi } from './connectionsApi';
import { ChangesNotice, ResolvedReviewSlot as ReviewSlot } from './ConnectionChanges';
import { CustomConnectorDialog } from './CustomConnectorDialog';
import {
  assignLocation,
  EnableWriteDialog,
  ListedApps,
  ReconnectNotice,
  useStartListed,
  type Redirect,
} from './ListedApps';
import { STEP_LABELS } from './useConnectorForm';

const INTRO =
  'Remote tool servers your agents can use. Connect an app, or add a custom connector and review its tools, then grant it to agents.';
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
  /** Sends the browser to a provider's sign-in; defaults to `window.location.assign`. */
  redirect?: Redirect;
}

type ListState =
  | { phase: 'loading' }
  | { phase: 'error' }
  | {
      phase: 'ready';
      connections: ConnectionItem[];
      connectors: ConnectorListItem[];
      listed: ListedConnectorItem[];
    };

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

/** Loads the lists on mount and on each new `version`; an expired session signs out. */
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
    Promise.all([api.listConnections(), api.listConnectors(), api.listListed()]).then(
      ([connections, connectors, listed]) => {
        if (live) setState({ phase: 'ready', connections, connectors, listed });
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

/** Title row and intro; the title takes focus when the page opens. */
function Header({ onBack }: { onBack?: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <>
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
      <p className="system-intro">{INTRO}</p>
    </>
  );
}

/** Whether write access can be asked for: an active OAuth connection, not yet writable, with its server bound. */
function canEnableWrite(item: ConnectionItem): boolean {
  return (
    item.auth_kind === 'oauth' &&
    item.status === 'active' &&
    item.mcp_server_id !== null &&
    !item.write_enabled
  );
}

/** What a connection row does besides showing itself. */
interface RowActions {
  listed: ListedConnectorItem[];
  busyId: string | null;
  onRemove: (item: ConnectionItem) => void;
  /** Starts the sign-in to a listed connector: connect, or reconnect. */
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

type ListsProps = Omit<RowActions, 'listed'> & {
  connections: ConnectionItem[];
  connectors: ConnectorListItem[];
  listed: ListedConnectorItem[];
};

function Lists({ connections, connectors, ...actions }: ListsProps) {
  return (
    <>
      <section aria-labelledby="connections-heading">
        <h2 id="connections-heading">Connections</h2>
        {connections.length === 0 && <p className="system-description">No connections yet.</p>}
        <ul className="connections-list">
          {connections.map((item) => (
            <ConnectionRow key={item.id} item={item} {...actions} />
          ))}
        </ul>
      </section>
      <ListedApps listed={actions.listed} busyId={actions.busyId} onConnect={actions.onStart} />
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
  ...actions
}: { state: ListState; retry: () => void } & Omit<RowActions, 'listed'>) {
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
  const { connections, connectors, listed } = state;
  return <Lists {...{ connections, connectors, listed }} {...actions} />;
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
  writing: ConnectionItem | null;
  setWriting: (item: ConnectionItem | null) => void;
  redirect: Redirect;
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

function WriteSlot({ api, onUnauthorized, writing, setWriting, redirect }: DialogsProps) {
  if (!writing) return null;
  return (
    <EnableWriteDialog
      item={writing}
      api={api}
      redirect={redirect}
      onUnauthorized={onUnauthorized}
      onClose={() => setWriting(null)}
    />
  );
}

interface ToolbarProps {
  onAdd: () => void;
  failure: RemoveFailure | null;
  startError: string;
}

function Toolbar({ onAdd, failure, startError }: ToolbarProps) {
  return (
    <>
      <p>
        <button type="button" className="button button-primary" onClick={onAdd}>
          Add a custom connector
        </button>
      </p>
      <p className="system-status" role="alert">
        {failure ? removeFailureText(failure) : startError}
      </p>
    </>
  );
}

/**
 * Full-page Connections view: the caller's connections, the listed apps (connect, reconnect, turn
 * on writing) and custom connectors, adding a custom connector, and removing a connection after
 * confirmation.
 * @param props - the connections client, the expiry callback, the back handler and the redirect.
 * @returns the page.
 */
export function ConnectionsPage(props: ConnectionsPageProps) {
  const { api, onUnauthorized, onBack, redirect = assignLocation } = props;
  const { state, reload, retry } = useConnectionsData(api, onUnauthorized);
  const [adding, setAdding] = useState(false);
  const [writing, setWriting] = useState<ConnectionItem | null>(null);
  const [reviewing, setReviewing] = useState<ConnectionItem | null>(null);
  const remove = useRemove(api);
  const listed = useStartListed({ api, redirect, onUnauthorized });
  const dialogs = { api, onUnauthorized, adding, setAdding, remove, reload, redirect };
  const actions = { busyId: listed.busyId, onRemove: remove.setTarget, onEnableWrite: setWriting };
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={onBack} />
        <Toolbar onAdd={() => setAdding(true)} failure={remove.failure} startError={listed.error} />
        <Body {...{ state, retry, ...actions }} onReview={setReviewing} onStart={listed.start} />
      </div>
      <AddSlot {...dialogs} writing={writing} setWriting={setWriting} />
      <RemoveSlot {...dialogs} writing={writing} setWriting={setWriting} />
      <WriteSlot {...dialogs} writing={writing} setWriting={setWriting} />
      <ReviewSlot {...{ api, onUnauthorized, reviewing, setReviewing, reload }} />
    </div>
  );
}
