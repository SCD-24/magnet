import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { ConfirmRemove } from './ConfirmRemove';
import type { ModelProviders } from './useModelProviders';

/** Where a user gets a Brave Search API key. */
export const BRAVE_KEY_URL = 'https://brave.com/search/api/';

const KEY_ID = 'web-search-key';
const ERROR_ID = 'web-search-key-error';

interface KeyFieldProps {
  value: string;
  label: string;
  error: string | undefined;
  inputRef: RefObject<HTMLInputElement | null>;
  onChange: (value: string) => void;
}

function KeyField({ value, label, error, inputRef, onChange }: KeyFieldProps) {
  return (
    <>
      <label className="field" htmlFor={KEY_ID}>
        {label}
        <input
          ref={inputRef}
          id={KEY_ID}
          type="password"
          value={value}
          autoComplete="off"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? ERROR_ID : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      {error && (
        <p id={ERROR_ID} className="field-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

interface FormProps {
  mp: ModelProviders;
  connected: boolean;
  onRemoveOpen: () => void;
}

/** Key form state: the typed key stays until the server accepts it; focus returns to the field. */
function useKeyForm(mp: ModelProviders) {
  const [key, setKey] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (mp.busy || key === '') return;
    const ok = await mp.saveWebSearchKey(key);
    if (ok) setKey('');
    input.current?.focus();
  };
  const remove = async (): Promise<boolean> => {
    const ok = await mp.removeWebSearchKey();
    if (ok) input.current?.focus();
    return ok;
  };
  return { key, setKey, input, submit, remove };
}

function GetKeyLink() {
  return (
    <a className="button" href={BRAVE_KEY_URL} target="_blank" rel="noopener noreferrer">
      Get a key<span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

interface ActionsProps {
  connected: boolean;
  canSave: boolean;
  busy: boolean;
  onRemove: () => Promise<boolean>;
  onRemoveOpen: () => void;
}

/** Save (never natively disabled while busy, so focus stays), Get a key, and Remove when On. */
function Actions({ connected, canSave, busy, onRemove, onRemoveOpen }: ActionsProps) {
  return (
    <div className="settings-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={!canSave}
        aria-disabled={busy || undefined}
      >
        {connected ? 'Replace key' : 'Save key'}
      </button>
      <GetKeyLink />
      {connected && (
        <ConfirmRemove
          action="Remove"
          subject="web search key"
          question="Remove web search key?"
          groupLabel="Confirm removing the web search key"
          onConfirm={onRemove}
          onOpen={onRemoveOpen}
        />
      )}
    </div>
  );
}

function KeyForm({ mp, connected, onRemoveOpen }: FormProps) {
  const form = useKeyForm(mp);
  return (
    <form onSubmit={(event) => void form.submit(event)}>
      <KeyField
        value={form.key}
        label={connected ? 'New Brave Search API key' : 'Brave Search API key'}
        error={mp.errors['web-search']}
        inputRef={form.input}
        onChange={form.setKey}
      />
      <Actions
        connected={connected}
        canSave={form.key !== ''}
        busy={mp.busy}
        onRemove={form.remove}
        onRemoveOpen={onRemoveOpen}
      />
    </form>
  );
}

function Status({ on, hint }: { on: boolean; hint: string | null }) {
  return (
    <div className="settings-row">
      <span className={on ? 'provider-connected' : 'provider-warning'}>{on ? 'On' : 'Off.'}</span>
      {on && hint && <span className="provider-hint">{hint}</span>}
      {!on && (
        <>
          {' '}
          <span className="settings-help">Add a key to let agents search the web.</span>
        </>
      )}
    </div>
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
      <Status on={web.connected} hint={web.keyHint} />
      <KeyForm mp={mp} connected={web.connected} onRemoveOpen={status.hide} />
      <p role="status" aria-live="polite" className="settings-status">
        {status.text}
      </p>
    </section>
  );
}
