import type { ConnectionItem, ListedConnectorItem } from '@magnet/api-contract';
import { useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError } from '../api';
import { listedErrorText, type ConnectionsApi } from './connectionsApi';

const START_FAILED = 'Could not start connecting. Try again.';
const WRITE_FAILED = 'Could not start turning on writing. Try again.';
const NOT_HTTPS = 'The sign-in address was not secure, so it was not opened.';
const CONSENT_CANCEL_ID = 'enable-write-cancel';

/** Sends the browser to a provider's authorize URL; injectable so tests can observe it. */
export type Redirect = (url: string) => void;

/**
 * Sends the browser to `url` with `window.location.assign`.
 * @param url - the authorize URL.
 */
export const assignLocation: Redirect = (url) => window.location.assign(url);

/**
 * Opens a provider's authorize URL, but only an https one.
 * @param url - the authorize URL the API returned.
 * @param redirect - what sends the browser there.
 * @returns true when the browser was sent there.
 */
export function openAuthorize(url: string, redirect: Redirect): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  redirect(parsed.href);
  return true;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

/** What a sign-in start needs: the call, the redirect and the expiry callback. */
export interface StartDeps {
  api: Pick<ConnectionsApi, 'startListed'>;
  redirect: Redirect;
  onUnauthorized: () => void;
}

/**
 * Starts the read-only sign-in to a listed connector and sends the browser to the provider.
 * Used for both connect and reconnect.
 * @param deps - the call, the redirect and the expiry callback.
 * @returns the start action, the listed id in flight and the failure text.
 */
export function useStartListed({ api, redirect, onUnauthorized }: StartDeps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const start = (listedId: string): void => {
    if (busyId !== null) return;
    setBusyId(listedId);
    setError('');
    api.startListed(listedId).then(
      ({ authorize_url }) => {
        if (!openAuthorize(authorize_url, redirect)) setError(NOT_HTTPS);
        setBusyId(null);
      },
      (e: unknown) => {
        setBusyId(null);
        if (isUnauthorized(e)) onUnauthorized();
        else setError(listedErrorText(e, START_FAILED));
      },
    );
  };
  return { start, busyId, error };
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * The listed connector an OAuth connection was made from, matched by its listed id. A custom
 * connection has an empty listed id, which no listed connector has, so it matches none.
 * @param item - the connection.
 * @param listed - the catalogue.
 * @returns the listed connector, or undefined when none matches.
 */
export function listedFor(
  item: ConnectionItem,
  listed: ListedConnectorItem[],
): ListedConnectorItem | undefined {
  if (item.auth_kind !== 'oauth') return undefined;
  return listed.find((l) => l.id === item.listed_id);
}

interface ReconnectProps {
  item: ConnectionItem;
  listed: ListedConnectorItem | undefined;
  busy: boolean;
  onReconnect: (listedId: string) => void;
}

/** Notice on a connection that needs reconnecting, with the action that signs in again. */
export function ReconnectNotice({ item, listed, busy, onReconnect }: ReconnectProps) {
  if (!listed) {
    return (
      <p className="notice">{`${item.name} needs reconnecting. Remove it and connect again.`}</p>
    );
  }
  return (
    <div className="notice">
      <p>{`${item.name} needs reconnecting. Its tools stop working until you sign in again.`}</p>
      <button
        type="button"
        className="button button-sm button-primary"
        aria-label={`Reconnect ${item.name}`}
        disabled={busy}
        onClick={() => onReconnect(listed.id)}
      >
        Reconnect
      </button>
    </div>
  );
}

function toolCount(count: number): string {
  return `${String(count)} tool${count === 1 ? '' : 's'}`;
}

interface ListedRowProps {
  item: ListedConnectorItem;
  busy: boolean;
  onConnect: () => void;
}

function ListedRow({ item, busy, onConnect }: ListedRowProps) {
  return (
    <li className="system-card">
      <h3 className="system-card-title">{item.name}</h3>
      <p className="system-description">{hostOf(item.endpoint)}</p>
      <p className="system-description">{toolCount(item.tools.length)}</p>
      <div className="app-actions">
        <button
          type="button"
          className="button button-sm button-primary"
          aria-label={`Connect ${item.name}`}
          disabled={busy}
          onClick={onConnect}
        >
          {busy ? 'Opening sign-in…' : 'Connect'}
        </button>
      </div>
    </li>
  );
}

/** Props of ListedApps. */
export interface ListedAppsProps {
  listed: ListedConnectorItem[];
  busyId: string | null;
  onConnect: (listedId: string) => void;
}

/** The reviewed apps a user may connect with one click (read-only first). */
export function ListedApps({ listed, busyId, onConnect }: ListedAppsProps) {
  return (
    <section aria-labelledby="listed-heading">
      <h2 id="listed-heading">Apps</h2>
      {listed.length === 0 && <p className="system-description">No apps to connect yet.</p>}
      <ul className="connections-list">
        {listed.map((item) => (
          <ListedRow
            key={item.id}
            item={item}
            busy={busyId === item.id}
            onConnect={() => onConnect(item.id)}
          />
        ))}
      </ul>
    </section>
  );
}

/** Props of EnableWriteDialog. */
export interface EnableWriteProps {
  item: ConnectionItem;
  api: Pick<ConnectionsApi, 'enableWrite'>;
  redirect: Redirect;
  onUnauthorized: () => void;
  onClose: () => void;
}

/** Busy flag, failure text and the submit that asks for write access once. */
function useEnableWrite({ item, api, redirect, onUnauthorized }: EnableWriteProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const fail = (text: string): void => {
    sending.current = false;
    setBusy(false);
    setError(text);
  };
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    api.enableWrite(item.id).then(
      ({ authorize_url }) => {
        if (!openAuthorize(authorize_url, redirect)) fail(NOT_HTTPS);
      },
      (e: unknown) =>
        isUnauthorized(e) ? onUnauthorized() : fail(listedErrorText(e, WRITE_FAILED)),
    );
  };
  return { busy, error, onSubmit };
}

function ConsentText({ name }: { name: string }) {
  return (
    <>
      <p className="settings-help">
        {`Write access lets your agents create, change and delete things in ${name} for you, using its write tools.`}
      </p>
      <p className="settings-help">
        {`Continuing re-opens the ${name} consent screen, where you approve the extra access. You come back here when it is done.`}
      </p>
    </>
  );
}

function ConsentActions({
  name,
  busy,
  onClose,
}: {
  name: string;
  busy: boolean;
  onClose: () => void;
}) {
  return (
    <div className="new-agent-actions">
      <button id={CONSENT_CANCEL_ID} type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={busy}>
        {`Continue to ${name}`}
      </button>
    </div>
  );
}

/**
 * Consent for write access on a connection; only Continue asks the API, then the browser goes to
 * the provider's consent screen. Cancel takes focus first.
 * @param props - the connection, the call, the redirect and the close callbacks.
 * @returns the modal.
 */
export function EnableWriteDialog(props: EnableWriteProps) {
  const { busy, error, onSubmit } = useEnableWrite(props);
  const { name } = props.item;
  return (
    <SettingsModal
      title={`Turn on writing for ${name}?`}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${CONSENT_CANCEL_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={onSubmit} aria-busy={busy}>
        <ConsentText name={name} />
        <p role="alert" className="field-error">
          {error}
        </p>
        <ConsentActions name={name} busy={busy} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
