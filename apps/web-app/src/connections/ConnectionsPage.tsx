import type {
  ConnectionItem,
  ConnectorListItem,
  DisconnectFailureBody,
  ListedConnectorItem,
} from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { isUnauthorized } from '../api';
import { SettingsPage } from '../settings/SettingsPage';
import { SettingsTabs } from '../settings/SettingsTabs';
import { disconnectFailureOf, type ConnectionsApi } from './connectionsApi';
import { ConnectedPanel, CustomPanel, type RowActions } from './ConnectionLists';
import { ResolvedReviewSlot as ReviewSlot } from './ConnectionChanges';
import { CustomConnectorDialog } from './CustomConnectorDialog';
import { assignLocation, EnableWriteDialog, useStartListed, type Redirect } from './ListedApps';
import { STEP_LABELS } from './useConnectorForm';

const DESCRIPTION = 'Remote tool servers your agents can use.';
const LEARN_MORE =
  'Connect an app, or add a custom connector and review its tools, then grant it to agents.';
const LOAD_FAILED = 'Could not load your connections.';

export interface ConnectionsPageProps {
  api: ConnectionsApi;
  onUnauthorized: () => void;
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

interface RemoveFailure {
  name: string;
  failure: DisconnectFailureBody;
}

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

type ConnectionsTab = 'connected' | 'custom';

const TABS: ReadonlyArray<{ id: ConnectionsTab; label: string }> = [
  { id: 'connected', label: 'Connected' },
  { id: 'custom', label: 'Custom connectors' },
];

type BodyProps = { state: ListState; retry: () => void; onAdd?: () => void } & Omit<
  RowActions,
  'listed'
>;

function LoadFailed({ retry }: { retry: () => void }) {
  return (
    <div className="files-error" role="alert">
      <p>{LOAD_FAILED}</p>
      <button type="button" className="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

function Body({ state, retry, onAdd, ...actions }: BodyProps) {
  const [tab, setTab] = useState<ConnectionsTab>('connected');
  if (state.phase === 'loading') return <p role="status">Loading your connections…</p>;
  if (state.phase === 'error') return <LoadFailed retry={retry} />;
  const { connections, connectors, listed } = state;
  return (
    <SettingsTabs
      tabs={TABS}
      active={tab}
      onSelect={setTab}
      panels={{
        connected: <ConnectedPanel {...{ connections, listed, onAdd }} {...actions} />,
        custom: <CustomPanel connectors={connectors} onAdd={onAdd} />,
      }}
    />
  );
}

export function removeFailureText({ name, failure }: RemoveFailure): string {
  const stopped = `Removing ${name} stopped: could not ${STEP_LABELS[failure.failed_step]}.`;
  const done = failure.completed_steps.map((step) => STEP_LABELS[step]);
  return done.length === 0 ? stopped : `${stopped} Already done: ${done.join(', ')}.`;
}

function useRemove(api: ConnectionsApi) {
  const [target, setTarget] = useState<ConnectionItem | null>(null);
  const [failure, setFailure] = useState<RemoveFailure | null>(null);
  const confirm = async (item: ConnectionItem): Promise<void> => {
    setFailure(null);
    try {
      await api.deleteConnection(item.id);
    } catch (error) {
      const body = disconnectFailureOf(error);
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

function Slots(props: DialogsProps) {
  return (
    <>
      <AddSlot {...props} />
      <RemoveSlot {...props} />
      <WriteSlot {...props} />
    </>
  );
}

function StatusLine({
  failure,
  startError,
}: {
  failure: RemoveFailure | null;
  startError: string;
}) {
  return (
    <p className="system-status" role="alert">
      {failure ? removeFailureText(failure) : startError}
    </p>
  );
}

function Frame({
  onAdd,
  onRefresh,
  children,
}: {
  onAdd?: () => void;
  onRefresh?: () => void;
  children: ReactNode;
}) {
  return (
    <SettingsPage
      width="list"
      title="Connections"
      description={DESCRIPTION}
      learnMore={<p>{LEARN_MORE}</p>}
      actions={
        onAdd && (
          <>
            {onRefresh && (
              <button type="button" className="button button-sm" onClick={onRefresh}>
                Refresh
              </button>
            )}
            <button type="button" className="button button-primary" onClick={onAdd}>
              Add connector
            </button>
          </>
        )
      }
    >
      {children}
    </SettingsPage>
  );
}

function useOpenDialogs() {
  const [adding, setAdding] = useState(false);
  const [writing, setWriting] = useState<ConnectionItem | null>(null);
  const [reviewing, setReviewing] = useState<ConnectionItem | null>(null);
  return { adding, setAdding, writing, setWriting, reviewing, setReviewing };
}

export function ConnectionsPage(props: ConnectionsPageProps) {
  const { api, onUnauthorized, redirect = assignLocation } = props;
  const { state, reload, retry } = useConnectionsData(api, onUnauthorized);
  const { adding, setAdding, writing, setWriting, reviewing, setReviewing } = useOpenDialogs();
  const remove = useRemove(api);
  const listed = useStartListed({ api, redirect, onUnauthorized });
  const dialogs = { api, onUnauthorized, adding, setAdding, remove, reload, redirect };
  const actions = { busyId: listed.busyId, onRemove: remove.setTarget, onEnableWrite: setWriting };
  const open = (): void => setAdding(true);
  return (
    <>
      <Frame onAdd={state.phase === 'ready' ? open : undefined} onRefresh={reload}>
        <StatusLine failure={remove.failure} startError={listed.error} />
        <Body
          {...{ state, retry, ...actions }}
          onAdd={state.phase === 'ready' ? undefined : open}
          onReview={setReviewing}
          onStart={listed.start}
        />
      </Frame>
      <Slots {...dialogs} writing={writing} setWriting={setWriting} />
      <ReviewSlot {...{ api, onUnauthorized, reviewing, setReviewing, reload }} />
    </>
  );
}
