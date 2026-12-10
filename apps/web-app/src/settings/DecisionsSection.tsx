import { useRef, useState, type FormEvent, type RefObject } from 'react';
import type { DecisionSource } from '@magnet/api-contract';
import type { Api } from '../api';
import { ConfirmRemove } from './ConfirmRemove';
import { RoutingForm } from './DecisionPickers';
import { useDecisions, type Decisions, type DecisionsData } from './useDecisions';
import { useModels } from './useModelPicker';

const KEY_ID = 'typesafe-key';
const KEY_ERROR_ID = 'typesafe-key-error';

function connected(data: DecisionsData, source: DecisionSource): boolean {
  return data.providers.some((p) => p.source === source && p.connected);
}

/** "<name> key: connected" in words, coloured by the existing status tokens. */
function KeyStatus({ name, on }: { name: string; on: boolean }) {
  return (
    <p className={on ? 'provider-connected' : 'provider-warning'}>
      {`${name} key: ${on ? 'connected' : 'not connected'}`}
    </p>
  );
}

function KeyField(props: { label: string; value: string; error: string; inputRef: KeyRef }) {
  const { label, value, error, inputRef } = props;
  return (
    <label className="field" htmlFor={KEY_ID}>
      {label}
      <input
        ref={inputRef.ref}
        id={KEY_ID}
        type="password"
        value={value}
        autoComplete="off"
        aria-invalid={Boolean(error)}
        aria-describedby={error ? KEY_ERROR_ID : undefined}
        onChange={(event) => inputRef.set(event.target.value)}
      />
    </label>
  );
}

interface KeyRef {
  ref: RefObject<HTMLInputElement | null>;
  set: (value: string) => void;
}

/** The typed key stays only in the input until the server accepts it; it is never shown. */
function useKeyForm(d: Decisions) {
  const [key, setKey] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (d.keyBusy || key === '') return;
    if (await d.saveKey(key)) setKey('');
    ref.current?.focus();
  };
  return { key, input: { ref, set: setKey }, submit };
}

function TypeSafeKey({ d, on }: { d: Decisions; on: boolean }) {
  const form = useKeyForm(d);
  return (
    <form className="key-controls" onSubmit={(event) => void form.submit(event)}>
      <KeyStatus name="TypeSafe" on={on} />
      <KeyField
        label={on ? 'New TypeSafe API key' : 'TypeSafe API key'}
        value={form.key}
        error={d.keyError}
        inputRef={form.input}
      />
      {d.keyError && (
        <p id={KEY_ERROR_ID} className="field-error" role="alert">
          {d.keyError}
        </p>
      )}
      <KeyActions d={d} on={on} canSave={form.key !== ''} />
    </form>
  );
}

function KeyActions({ d, on, canSave }: { d: Decisions; on: boolean; canSave: boolean }) {
  return (
    <div className="settings-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={!canSave}
        aria-disabled={d.keyBusy || undefined}
      >
        {on ? 'Replace key' : 'Save key'}
      </button>
      {on && (
        <ConfirmRemove
          action="Remove"
          subject="TypeSafe key"
          question="Remove TypeSafe key?"
          groupLabel="Confirm removing the TypeSafe key"
          onConfirm={d.removeKey}
        />
      )}
    </div>
  );
}

function DeciderNote({ openrouter }: { openrouter: boolean }) {
  return (
    <>
      <p className="settings-help">
        The decider can be a chat model from any provider connected in Model providers (Anthropic,
        OpenAI, OpenRouter or Google Gemini), TypeSafe with its own key below, or Jev through
        OpenRouter, which uses your OpenRouter key and needs no key here.
      </p>
      <KeyStatus name="OpenRouter (only needed for Jev)" on={openrouter} />
    </>
  );
}

function LoadState({ d }: { d: Decisions }) {
  if (!d.loadFailed) return <p className="settings-help">Loading…</p>;
  return (
    <div className="settings-actions">
      <p className="field-error" role="alert">
        Could not load your decision settings.
      </p>
      <button type="button" className="button" onClick={d.retry}>
        Try again
      </button>
    </div>
  );
}

interface BodyProps extends DecisionsSectionProps {
  d: Decisions;
  data: DecisionsData;
}

/** Shown once the routing loads; only then is the model catalogue fetched. */
function Body({ api, onUnauthorized, d, data }: BodyProps) {
  const catalog = useModels(api, onUnauthorized);
  return (
    <>
      <TypeSafeKey d={d} on={connected(data, 'typesafe')} />
      <DeciderNote openrouter={connected(data, 'openrouter')} />
      <RoutingForm d={d} data={data} catalog={catalog} />
    </>
  );
}

/** Props of DecisionsSection. */
export interface DecisionsSectionProps {
  api: Api;
  onUnauthorized: () => void;
}

/**
 * The Decisions settings: the TypeSafe key, the decider, the model for each tier and whether a
 * sub-agent may run on a stronger model than its parent.
 * @param props - backend and unauthorized handler.
 * @returns the section.
 */
export function DecisionsSection({ api, onUnauthorized }: DecisionsSectionProps) {
  const d = useDecisions(api, onUnauthorized);
  return (
    <section id="decisions" className="settings-section" aria-labelledby="decisions-heading">
      <h3 id="decisions-heading">Decisions</h3>
      <p className="settings-help">
        Pick the model that decides how hard a task is, and the model each tier runs on.
      </p>
      {d.data ? <Body {...{ api, onUnauthorized, d }} data={d.data} /> : <LoadState d={d} />}
      <p role="status" aria-live="polite" className="settings-status">
        {d.status}
      </p>
    </section>
  );
}
