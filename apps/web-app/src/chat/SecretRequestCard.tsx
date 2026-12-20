import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent, Api } from '../api';
import {
  MIN_SECRET_VALUE_LENGTH,
  alignedValues,
  isSecretAuthError,
  secretErrorText,
  type SecretsApi,
} from '../secretsApi';
import type { ChatState } from './chatTypes';
import {
  enteredFor,
  entryComplete,
  isOnlyRequester,
  secretAgentName,
  secretAgentsText,
  secretPrefixesText,
  useSecretDraft,
  useSecretRequests,
  type SecretDraft,
  type SecretRequests as Control,
  type SecretShape,
} from './secretRequests';

const COMPOSER_SELECTOR = 'textarea[aria-label="Message"]';
const NEVER_SEES_NOTE = 'The value goes straight to the secret store. The agent never sees it.';
const MIXED_NOTE =
  'The values go straight to the secret store. The agent never sees the secret values; responses can show it the others.';
const NOT_SECRET_LABEL = 'Not secret: shown back in Settings';

const cardDomId = (id: string): string => `secret-request-${id}`;

function hasPublicValue(row: SecretShape): boolean {
  return row.scheme === 'headers' && row.injections.some(({ secret }) => !secret);
}

function focusComposer(): void {
  document.querySelector<HTMLElement>(COMPOSER_SELECTOR)?.focus();
}

interface CardProps {
  row: SecretSummary;
  agentName: string;
  agents: Agent[];
  secrets: SecretsApi;
  control: Control;
  onUnauthorized: () => void;
}

function useCardCall({ onUnauthorized }: Pick<CardProps, 'onUnauthorized'>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (call: () => Promise<unknown>, done: () => void): void => {
    setBusy(true);
    setError('');
    call()
      .then(done)
      .catch((failure: unknown) => {
        if (isSecretAuthError(failure)) onUnauthorized();
        else setError(secretErrorText(failure));
      })
      .finally(() => setBusy(false));
  };
  return { busy, error, run };
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="approval-arg">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function CardDetails({ row, agentName, agents }: Pick<CardProps, 'row' | 'agentName' | 'agents'>) {
  return (
    <dl className="approval-args">
      <Detail label="Agent">{agentName}</Detail>
      <Detail label="Name">{row.name}</Detail>
      <Detail label="Host">{row.host}</Detail>
      <Detail label="Prefixes">{secretPrefixesText(row)}</Detail>
      <Detail label="Agents">
        {secretAgentsText(row, agents)}
        {isOnlyRequester(row) && ' (Only this agent)'}
      </Detail>
      {row.reason !== null && <Detail label="Reason">{row.reason}</Detail>}
    </dl>
  );
}

export interface SecretValueFieldProps {
  id: string;
  label: string;
  value: string;
  error: string;
  onChange: (value: string) => void;
  masked?: boolean;
  errorId?: string;
}

function NotSecretText({ id }: { id: string }) {
  if (!id) return null;
  return (
    <p id={id} className="settings-help">
      {NOT_SECRET_LABEL}
    </p>
  );
}

export function SecretValueField(props: SecretValueFieldProps) {
  const { id, label, value, error, onChange, masked = true, errorId = `${id}-error` } = props;
  const publicId = masked ? '' : `${id}-public`;
  const describedBy = [publicId, error ? errorId : ''].filter(Boolean).join(' ');
  return (
    <>
      <label className="field" htmlFor={id}>
        {label}
        <input
          id={id}
          type={masked ? 'password' : 'text'}
          value={value}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error !== ''}
          aria-describedby={describedBy || undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      <NotSecretText id={publicId} />
    </>
  );
}

export function SecretErrorText({ id, text }: { id: string; text: string }) {
  if (!text) return null;
  return (
    <p id={id} className="field-error" role="alert">
      {text}
    </p>
  );
}

export interface SecretValueInputProps {
  id: string;
  label: string;
  entry: { value: string; error: string; setValue: (value: string) => void };
}

export function SecretValueInput({ id, label, entry }: SecretValueInputProps) {
  const { value, error, setValue } = entry;
  return (
    <>
      <SecretValueField {...{ id, label, value, error }} onChange={setValue} />
      <SecretErrorText id={`${id}-error`} text={error} />
    </>
  );
}

export interface SecretEntryFieldsProps {
  id: string;
  label: string;
  row: SecretShape;
  entry: SecretDraft & {
    error: string;
    setValue: (value: string) => void;
    setValues: (values: string[]) => void;
  };
}

function HeaderValueFields({ id, label, row, entry }: SecretEntryFieldsProps) {
  const { error, setValues } = entry;
  const values = alignedValues(row.injections, entry.values);
  const errorId = `${id}-error`;
  return (
    <fieldset className="settings-fieldset" aria-describedby={`${id}-help`}>
      <legend>{label}</legend>
      <p id={`${id}-help`} className="settings-help">
        Secret values need at least {MIN_SECRET_VALUE_LENGTH} characters.
      </p>
      {row.injections.map(({ name, secret }, index) => (
        <SecretValueField
          key={name}
          id={`${id}-${String(index)}`}
          label={name}
          masked={secret}
          value={values[index] ?? ''}
          {...{ error, errorId }}
          onChange={(text) => setValues(values.map((old, at) => (at === index ? text : old)))}
        />
      ))}
      <SecretErrorText id={errorId} text={error} />
    </fieldset>
  );
}

export function SecretEntryFields(props: SecretEntryFieldsProps) {
  if (props.row.scheme === 'headers') return <HeaderValueFields {...props} />;
  const { id, label, entry } = props;
  return <SecretValueInput {...{ id, label, entry }} />;
}

function useCardForm({ row, secrets, control, onUnauthorized }: CardProps) {
  const draft = useSecretDraft();
  const { busy, error, run } = useCardCall({ onUnauthorized });
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const entered = enteredFor(row, draft);
    draft.clear();
    run(
      () => secrets.setValue(row.id, entered),
      () => control.markSaved(row),
    );
  };
  const dismiss = (): void =>
    run(
      () => secrets.revoke(row.id),
      () => {
        focusComposer();
        control.forget(row.id);
      },
    );
  return { ...draft, complete: entryComplete(row, draft), busy, error, submit, dismiss };
}

type CardForm = ReturnType<typeof useCardForm>;

function CardButtons({ name, form }: { name: string; form: CardForm }) {
  return (
    <div className="approval-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={form.busy || !form.complete}
      >
        Save<span className="visually-hidden"> {name}</span>
      </button>
      <button type="button" className="button" disabled={form.busy} onClick={form.dismiss}>
        Dismiss<span className="visually-hidden"> {name}</span>
      </button>
    </div>
  );
}

function PendingCard(props: CardProps) {
  const { row, agentName, agents } = props;
  const form = useCardForm(props);
  const domId = cardDomId(row.id);
  return (
    <section className="approval approval-pending" aria-labelledby={`${domId}-title`}>
      <h3 id={`${domId}-title`} className="approval-title">
        Secret requested: {row.name}
      </h3>
      <CardDetails row={row} agentName={agentName} agents={agents} />
      <p className="approval-meta">{hasPublicValue(row) ? MIXED_NOTE : NEVER_SEES_NOTE}</p>
      <form onSubmit={form.submit}>
        <SecretEntryFields
          id={`${domId}-value`}
          label={`Value for ${row.name}`}
          row={row}
          entry={form}
        />
        <CardButtons name={row.name} form={form} />
      </form>
    </section>
  );
}

function SavedCard({ row, agentName, control }: Pick<CardProps, 'row' | 'agentName' | 'control'>) {
  const close = useRef<HTMLButtonElement>(null);
  const domId = cardDomId(row.id);
  useEffect(() => close.current?.focus(), []);
  const onClose = (): void => {
    focusComposer();
    control.forget(row.id);
  };
  return (
    <section className="approval" aria-labelledby={`${domId}-title`}>
      <h3 id={`${domId}-title`} className="approval-title">
        Secret saved: {row.name}
      </h3>
      <p className="approval-status">
        Saved - {agentName} can now use it for {row.host}; it never sees the{' '}
        {hasPublicValue(row) ? 'secret values' : 'value'}.
      </p>
      <button ref={close} type="button" className="button button-sm" onClick={onClose}>
        Close<span className="visually-hidden"> {row.name}</span>
      </button>
    </section>
  );
}

export interface SecretRequestsProps {
  api: Api;
  agents: Agent[];
  state: ChatState;
  threadId?: string | undefined;
  onUnauthorized: () => void;
  onWaiting?: (waiting: boolean) => void;
}

function SecretRequestList(props: SecretRequestsProps & { secrets: SecretsApi }) {
  const { secrets, agents, state, onUnauthorized, threadId } = props;
  const control = useSecretRequests(secrets, state, onUnauthorized, threadId);
  const waiting = control.requests.length > 0;
  const { onWaiting } = props;
  useEffect(() => onWaiting?.(waiting), [waiting, onWaiting]);
  const nameOf = (row: SecretSummary): string => secretAgentName(agents, row.requestedByAgent);
  const shared = { secrets, control, agents, onUnauthorized };
  return (
    <>
      {control.saved.map((row) => (
        <SavedCard key={row.id} row={row} agentName={nameOf(row)} control={control} />
      ))}
      {control.requests.map((row) => (
        <PendingCard key={row.id} row={row} agentName={nameOf(row)} {...shared} />
      ))}
    </>
  );
}

export function SecretRequests(props: SecretRequestsProps) {
  const { secrets } = props.api;
  if (!secrets) return null;
  return <SecretRequestList {...props} secrets={secrets} />;
}
