import { useState, type FormEvent } from 'react';
import type { ModelProvider, ModelProviderStatus } from '../api';
import { AuthModeSwitch } from './AuthModeSwitch';
import { ConfirmRemove } from './ConfirmRemove';
import { KeyEntry, KeyOpener, KeyRow, RowStatus, useKeyEntry, type KeyEntryState } from './KeyRow';
import { useModelProviders, type ModelProviders } from './useModelProviders';
import { WebSearchRow } from './WebSearchRow';
import { WhereIcon } from './WhereChip';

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
  gemini: { name: 'Google Gemini' },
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

function DisconnectCell({ row, mp }: RowProps) {
  const name = COPY[row.provider].name;
  return (
    <ConfirmRemove
      action="Disconnect"
      subject={name}
      question={`Disconnect ${name}?`}
      groupLabel={`Confirm disconnecting ${name}`}
      onConfirm={() => mp.disconnect(row.provider)}
    />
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

function startDescribedBy(row: ModelProviderStatus, mp: ModelProviders): string | undefined {
  return mp.subErrors[row.provider] ? subErrorId(row) : undefined;
}

/** The label of the sign-in button, when this provider offers a subscription and it is available. */
function subscriptionLabel(row: ModelProviderStatus): string | undefined {
  return row.subscriptionAvailable ? COPY[row.provider].subscriptionButton : undefined;
}

function StartButton({ row, mp, label }: RowProps & { label: string }) {
  return (
    <button
      type="button"
      className="button"
      disabled={mp.busy}
      aria-describedby={startDescribedBy(row, mp)}
      onClick={() => void mp.startSubscription(row.provider)}
    >
      {label}
    </button>
  );
}

function ReconnectButton({ row, mp }: RowProps) {
  return (
    <button
      type="button"
      className="button button-primary"
      disabled={mp.busy}
      aria-describedby={startDescribedBy(row, mp)}
      onClick={() => void mp.startSubscription(row.provider)}
    >
      Reconnect
    </button>
  );
}

function RowStatusLine({ row }: { row: ModelProviderStatus }) {
  if (!row.connected) return <RowStatus tone="muted" icon="dash" text="Not connected" />;
  const parts = row.authKind ? [AUTH_LABEL[row.authKind]] : [];
  return (
    <RowStatus tone="positive" icon="check" text="Connected" parts={parts} hint={row.keyHint} />
  );
}

interface Parts {
  /** Whether the Add key opener belongs in this row. */
  addKey: boolean;
  /** Whether the start-subscription button (and its note) belongs in this row. */
  start: boolean;
  reauth: boolean;
  switchMode: boolean;
}

/** Which controls the row shows, from its credentials. */
function partsOf(row: ModelProviderStatus, mp: ModelProviders): Parts {
  const label = subscriptionLabel(row);
  const awaiting = mp.awaiting === row.provider;
  const reauth = row.connected && row.status === 'needs_reauth' && !awaiting;
  if (!row.connected)
    return { addKey: true, start: Boolean(label) && !awaiting, reauth, switchMode: false };
  const both = row.hasApiKey && row.hasSubscription;
  return {
    addKey: Boolean(label) && row.hasSubscription && !row.hasApiKey,
    start: Boolean(label) && row.hasApiKey && !row.hasSubscription && !awaiting,
    reauth,
    switchMode: Boolean(label) && both,
  };
}

function RowActions(props: RowProps & { entry: KeyEntryState; parts: Parts; detailId: string }) {
  const { row, mp, entry, parts, detailId } = props;
  const label = subscriptionLabel(row);
  const name = COPY[row.provider].name;
  return (
    <>
      {parts.addKey && (
        <KeyOpener
          entry={entry}
          label="Add key"
          subject={name}
          detailId={detailId}
          primary={!row.connected}
        />
      )}
      {parts.start && label && <StartButton row={row} mp={mp} label={label} />}
      {parts.reauth && COPY[row.provider].subscriptionButton && (
        <ReconnectButton row={row} mp={mp} />
      )}
      {row.connected && <DisconnectCell row={row} mp={mp} />}
    </>
  );
}

interface DetailProps extends RowProps {
  entry: KeyEntryState;
  parts: Parts;
}

function ReauthNote() {
  return (
    <p className="provider-warning">
      <WhereIcon icon="warning" tone="warning" />
      {REAUTH_TEXT}
    </p>
  );
}

/** The subscription controls of the detail area: code form, sign-in note, switch. */
function SubscriptionDetail({ row, mp, parts }: RowProps & { parts: Parts }) {
  const label = subscriptionLabel(row);
  return (
    <>
      {mp.awaiting === row.provider && label && <CodeForm row={row} mp={mp} />}
      {parts.reauth && <ReauthNote />}
      {parts.switchMode && label && <AuthModeSwitch row={row} mp={mp} label={label} />}
      {parts.start && <span className="settings-help">{SUBSCRIPTION_NOTE}</span>}
    </>
  );
}

/** The key entry, or the last key error when the entry is closed (a Disconnect error). */
function KeyDetail({ row, mp, entry }: RowProps & { entry: KeyEntryState }) {
  const error = mp.errors[row.provider];
  if (!entry.open) return <ErrorText id={`${row.provider}-error`} text={error} />;
  return (
    <KeyEntry
      id={`${row.provider}-key`}
      label="API key"
      error={error}
      busy={mp.busy}
      onSave={(value) => mp.saveKey(row.provider, value)}
      onDone={entry.done}
      onCancel={entry.cancel}
    />
  );
}

function RowDetail(props: DetailProps) {
  return (
    <>
      <SubscriptionDetail {...props} />
      <KeyDetail {...props} />
      <ErrorText id={subErrorId(props.row)} text={props.mp.subErrors[props.row.provider]} />
    </>
  );
}

function hasDetail({ row, mp, entry, parts }: DetailProps): boolean {
  const subscription = mp.awaiting === row.provider && Boolean(subscriptionLabel(row));
  const errors = mp.errors[row.provider] || mp.subErrors[row.provider];
  return (
    entry.open || Boolean(errors) || subscription || parts.reauth || parts.switchMode || parts.start
  );
}

function ProviderRow({ row, mp }: RowProps) {
  const entry = useKeyEntry();
  const parts = partsOf(row, mp);
  const detailId = `${row.provider}-detail`;
  const detail = { row, mp, entry, parts };
  return (
    <KeyRow
      as="li"
      className={`provider-${row.provider}`}
      name={COPY[row.provider].name}
      headingRef={entry.heading}
      status={<RowStatusLine row={row} />}
      actions={<RowActions {...detail} detailId={detailId} />}
      detail={hasDetail(detail) ? <RowDetail {...detail} /> : undefined}
      detailId={detailId}
    />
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
 * Connect, reconnect or disconnect each model provider, then the web search key.
 * @param props - backend, unauthorized handler and change callback.
 * @returns the section.
 */
export function ModelProvidersSection(props: ModelProvidersSectionProps) {
  const mp = useModelProviders(props.api, props.onUnauthorized, props.onChanged);
  return (
    <>
      <ProvidersSection mp={mp} />
      <WebSearchRow mp={mp} />
    </>
  );
}

function ProvidersSection({ mp }: { mp: ModelProviders }) {
  return (
    <section id="model-providers" className="settings-section" aria-labelledby="providers-heading">
      <h3 id="providers-heading">Model providers</h3>
      {mp.rows === null ? (
        <LoadState mp={mp} />
      ) : (
        <>
          {mp.loadFailed && <LoadError mp={mp} />}
          <ul className="account-rows">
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
