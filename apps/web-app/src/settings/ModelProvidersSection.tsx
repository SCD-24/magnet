import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ModelProvider, ModelProviderStatus } from '../api';
import { useModelProviders, type ModelProviders } from './useModelProviders';

interface Copy {
  name: string;
  subscriptionButton?: string;
  codeLabel?: string;
}

const COPY: Record<ModelProvider, Copy> = {
  anthropic: {
    name: 'Anthropic',
    subscriptionButton: 'Use my Claude subscription',
    codeLabel: 'Paste the code',
  },
  openai: {
    name: 'OpenAI',
    subscriptionButton: 'Use my ChatGPT subscription',
    codeLabel: 'Paste the address you were sent to',
  },
  openrouter: { name: 'OpenRouter' },
};
const AUTH_LABEL = { api_key: 'API key', subscription: 'Subscription' } as const;
const REAUTH_TEXT = 'Sign-in expired. Reconnect to keep using this provider.';
const SUBSCRIPTION_NOTE =
  "Subscription access relies on the vendor's sign-in and may stop working.";

interface RowProps {
  row: ModelProviderStatus;
  mp: ModelProviders;
}

const subErrorId = (row: ModelProviderStatus): string => `${row.provider}-sub-error`;

function ErrorText({ id, text }: { id: string; text?: string }) {
  if (!text) return null;
  return (
    <p id={id} className="field-error" role="alert">
      {text}
    </p>
  );
}

interface ConfirmProps extends RowProps {
  onCancel: () => void;
}

function ConfirmDisconnect({ row, mp, onCancel }: ConfirmProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const name = COPY[row.provider].name;
  return (
    <div role="group" aria-label={`Confirm disconnecting ${name}`} className="settings-confirm">
      <span>Disconnect {name}?</span>
      <button
        type="button"
        className="button button-deny"
        onClick={() => void mp.disconnect(row.provider)}
      >
        Disconnect
      </button>
      <button ref={cancel} type="button" className="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

function DisconnectCell({ row, mp }: RowProps) {
  const [confirming, setConfirming] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  useEffect(() => {
    if (confirming || !restore.current) return;
    restore.current = false;
    button.current?.focus();
  }, [confirming]);
  const cancel = (): void => {
    restore.current = true;
    setConfirming(false);
  };
  if (confirming) return <ConfirmDisconnect row={row} mp={mp} onCancel={cancel} />;
  return (
    <button
      ref={button}
      type="button"
      className="button button-deny"
      onClick={() => setConfirming(true)}
    >
      Disconnect<span className="visually-hidden"> {COPY[row.provider].name}</span>
    </button>
  );
}

interface KeyInputProps {
  id: string;
  value: string;
  error?: string;
  onChange: (value: string) => void;
}

function KeyInput({ id, value, error, onChange }: KeyInputProps) {
  return (
    <label className="field" htmlFor={id}>
      API key
      <input
        id={id}
        type="password"
        value={value}
        autoComplete="off"
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function KeyForm({ row, mp }: RowProps) {
  const [key, setKey] = useState('');
  const id = `${row.provider}-key`;
  const error = mp.errors[row.provider];
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const value = key;
    setKey('');
    void mp.saveKey(row.provider, value);
  };
  return (
    <form onSubmit={submit}>
      <KeyInput id={id} value={key} error={error} onChange={setKey} />
      <ErrorText id={`${id}-error`} text={error} />
      <button type="submit" className="button button-primary" disabled={mp.busy || key === ''}>
        Save key
      </button>
    </form>
  );
}

function CodeInput(props: RowProps & { value: string; onChange: (v: string) => void }) {
  const { row, mp, value, onChange } = props;
  const id = `${row.provider}-code`;
  const error = mp.subErrors[row.provider];
  return (
    <label className="field" htmlFor={id}>
      {COPY[row.provider].codeLabel}
      <input
        id={id}
        type="text"
        value={value}
        autoComplete="off"
        aria-invalid={Boolean(error)}
        aria-describedby={error ? subErrorId(row) : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function CodeForm({ row, mp }: RowProps) {
  const [code, setCode] = useState('');
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void mp.completeSubscription(row.provider, code.trim());
  };
  return (
    <form onSubmit={submit}>
      <CodeInput row={row} mp={mp} value={code} onChange={setCode} />
      <button type="submit" className="button button-primary" disabled={mp.busy || code === ''}>
        Finish connecting
      </button>
    </form>
  );
}

function SubscriptionStart({ row, mp, label }: RowProps & { label: string }) {
  return (
    <div className="settings-actions">
      <button
        type="button"
        className="button"
        disabled={mp.busy}
        aria-describedby={mp.subErrors[row.provider] ? subErrorId(row) : undefined}
        onClick={() => void mp.startSubscription(row.provider)}
      >
        {label}
      </button>
      <span className="settings-help">{SUBSCRIPTION_NOTE}</span>
    </div>
  );
}

function Subscription({ row, mp }: RowProps) {
  const label = COPY[row.provider].subscriptionButton;
  if (!label || !row.subscriptionAvailable) return null;
  if (mp.awaiting === row.provider) return <CodeForm row={row} mp={mp} />;
  return <SubscriptionStart row={row} mp={mp} label={label} />;
}

function Reauth({ row, mp }: RowProps) {
  const label = COPY[row.provider].subscriptionButton;
  if (mp.awaiting === row.provider) return <CodeForm row={row} mp={mp} />;
  return (
    <div className="settings-actions">
      <span className="provider-warning">{REAUTH_TEXT}</span>
      {label && (
        <button
          type="button"
          className="button button-primary"
          disabled={mp.busy}
          aria-describedby={mp.subErrors[row.provider] ? subErrorId(row) : undefined}
          onClick={() => void mp.startSubscription(row.provider)}
        >
          Reconnect
        </button>
      )}
    </div>
  );
}

function Connected({ row, mp }: RowProps) {
  const reauth = row.status === 'needs_reauth';
  return (
    <div className="settings-actions">
      <span className="provider-connected">Connected</span>
      {row.authKind && <span>{AUTH_LABEL[row.authKind]}</span>}
      {row.keyHint && <span className="provider-hint">{row.keyHint}</span>}
      <DisconnectCell row={row} mp={mp} />
      {reauth && <Reauth row={row} mp={mp} />}
    </div>
  );
}

function ProviderRow({ row, mp }: RowProps) {
  const { name } = COPY[row.provider];
  const error = mp.errors[row.provider];
  return (
    <li className={`provider-row provider-${row.provider}`}>
      <h4>{name}</h4>
      {row.connected ? (
        <Connected row={row} mp={mp} />
      ) : (
        <>
          <KeyForm row={row} mp={mp} />
          <Subscription row={row} mp={mp} />
        </>
      )}
      {row.connected && <ErrorText id={`${row.provider}-error`} text={error} />}
      <ErrorText id={subErrorId(row)} text={mp.subErrors[row.provider]} />
    </li>
  );
}

function LoadError({ mp }: { mp: ModelProviders }) {
  return (
    <div className="settings-actions">
      <p className="field-error" role="alert">
        Could not load your model providers.
      </p>
      <button type="button" className="button" onClick={mp.retry}>
        Try again
      </button>
    </div>
  );
}

function LoadState({ mp }: { mp: ModelProviders }) {
  if (!mp.loadFailed) return <p className="settings-help">Loading…</p>;
  return <LoadError mp={mp} />;
}

/** Props of ModelProvidersSection. */
export interface ModelProvidersSectionProps {
  api: Parameters<typeof useModelProviders>[0];
  onUnauthorized: () => void;
  /** Called after a connect or disconnect so session readiness refreshes. */
  onChanged: (ready?: boolean) => void;
}

/**
 * Connect, reconnect or disconnect each model provider.
 * @param props - backend, unauthorized handler and change callback.
 * @returns the section.
 */
export function ModelProvidersSection(props: ModelProvidersSectionProps) {
  const mp = useModelProviders(props.api, props.onUnauthorized, props.onChanged);
  return (
    <section id="model-providers" className="settings-section" aria-labelledby="providers-heading">
      <h3 id="providers-heading">Model providers</h3>
      {mp.rows === null ? (
        <LoadState mp={mp} />
      ) : (
        <>
          {mp.loadFailed && <LoadError mp={mp} />}
          <ul className="provider-list">
            {mp.rows.map((row) => (
              <ProviderRow key={row.provider} row={row} mp={mp} />
            ))}
          </ul>
        </>
      )}
      <p role="status" aria-live="polite" className="settings-status">
        {mp.status}
      </p>
    </section>
  );
}
