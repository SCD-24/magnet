import { useEffect, useState } from 'react';
import { ConfirmRemove } from './ConfirmRemove';
import { KeyEntry, KeyOpener, KeyRow, RowStatus, useKeyEntry, type KeyEntryState } from './KeyRow';
import type { ModelProviders } from './useModelProviders';

/** Where a user gets a Brave Search API key. */
export const BRAVE_KEY_URL = 'https://brave.com/search/api/';

const KEY_ID = 'web-search-key';

function GetKeyLink() {
  return (
    <a className="button" href={BRAVE_KEY_URL} target="_blank" rel="noopener noreferrer">
      Get a key<span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

interface RowProps {
  mp: ModelProviders;
  connected: boolean;
  hint: string | null;
  onRemoveOpen: () => void;
}

const DETAIL_ID = 'web-search-detail';

type ActionProps = Omit<RowProps, 'hint'> & { entry: KeyEntryState };

function RemoveKey({
  mp,
  entry,
  onOpen,
}: {
  mp: ModelProviders;
  entry: KeyEntryState;
  onOpen: () => void;
}) {
  const remove = async (): Promise<boolean> => {
    const ok = await mp.removeWebSearchKey();
    if (ok) entry.focusHeading();
    return ok;
  };
  return (
    <ConfirmRemove
      action="Remove"
      subject="web search key"
      question="Remove web search key?"
      groupLabel="Confirm removing the web search key"
      onConfirm={remove}
      onOpen={onOpen}
    />
  );
}

function Actions({ mp, connected, entry, onRemoveOpen }: ActionProps) {
  const label = connected ? 'Replace key' : 'Add key';
  return (
    <>
      <KeyOpener
        entry={entry}
        {...{ label, detailId: DETAIL_ID, primary: !connected }}
        subject="Brave Search"
      />
      <GetKeyLink />
      {connected && <RemoveKey mp={mp} entry={entry} onOpen={onRemoveOpen} />}
    </>
  );
}

function Entry({ mp, connected, entry }: Omit<ActionProps, 'onRemoveOpen'>) {
  return (
    <KeyEntry
      id={KEY_ID}
      label={connected ? 'New Brave Search API key' : 'Brave Search API key'}
      error={mp.errors['web-search']}
      busy={mp.busy}
      onSave={mp.saveWebSearchKey}
      onDone={entry.done}
      onCancel={entry.cancel}
    />
  );
}

function Detail(props: Omit<ActionProps, 'onRemoveOpen'>) {
  return (
    <>
      {!props.connected && (
        <span className="settings-help">Add a key to let agents search the web.</span>
      )}
      {props.entry.open && <Entry {...props} />}
    </>
  );
}

function BraveRow(props: RowProps) {
  const { mp, connected, hint } = props;
  const entry = useKeyEntry();
  const status = connected ? (
    <RowStatus tone="positive" icon="check" text="On" hint={hint} />
  ) : (
    <RowStatus tone="muted" icon="dash" text="Off" />
  );
  return (
    <KeyRow
      name="Brave Search"
      headingRef={entry.heading}
      status={status}
      actions={<Actions {...{ mp, connected, entry, onRemoveOpen: props.onRemoveOpen }} />}
      detail={connected && !entry.open ? undefined : <Detail {...{ mp, connected, entry }} />}
      detailId={DETAIL_ID}
    />
  );
}

/** The status text: hidden once a confirmation opens, shown again when the status changes. */
function useStatusText(status: string) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    setHidden(false);
  }, [status]);
  return { text: hidden ? '' : status, hide: () => setHidden(true) };
}

/**
 * The user's Brave Search key: on or off, save or replace the key, remove it (after asking), and
 * where to get one. Renders nothing while the deployment has no search provider (or before the
 * first load).
 * @param props - the model providers state.
 * @returns the section, or null.
 */
export function WebSearchRow({ mp }: { mp: ModelProviders }) {
  const status = useStatusText(mp.webStatus);
  const web = mp.webSearch;
  if (!web?.available) return null;
  return (
    <section
      id="web-search"
      className="settings-section key-controls"
      aria-labelledby="web-search-heading"
    >
      <h3 id="web-search-heading">Web search</h3>
      <p className="settings-help">
        Lets your agents search the web with Brave Search, using your own key.
      </p>
      <BraveRow mp={mp} connected={web.connected} hint={web.keyHint} onRemoveOpen={status.hide} />
      <p role="status" aria-live="polite" className="settings-status">
        {status.text}
      </p>
    </section>
  );
}
