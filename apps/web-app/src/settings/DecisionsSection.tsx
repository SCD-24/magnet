import type { DecisionSource } from '@magnet/api-contract';
import type { Api } from '../api';
import { ConfirmRemove } from './ConfirmRemove';
import { KeyEntry, KeyOpener, KeyRow, RowStatus, useKeyEntry, type KeyEntryState } from './KeyRow';
import { RoutingForm } from './DecisionPickers';
import { useDecisions, type Decisions, type DecisionsData } from './useDecisions';
import { useModels } from './useModelPicker';
import { WhereIcon } from './WhereChip';

const KEY_ID = 'typesafe-key';

function connected(data: DecisionsData, source: DecisionSource): boolean {
  return data.providers.some((p) => p.source === source && p.connected);
}

/** "<name> key: connected" in words, coloured by the existing status tokens. */
function KeyStatus({ name, on }: { name: string; on: boolean }) {
  return (
    <p className={on ? 'provider-connected' : 'provider-warning'}>
      <WhereIcon icon={on ? 'check' : 'dash'} tone={on ? 'positive' : 'warning'} />
      {`${name} key: ${on ? 'connected' : 'not connected'}`}
    </p>
  );
}

const DETAIL_ID = 'typesafe-detail';

function RemoveKey({ d, entry }: { d: Decisions; entry: KeyEntryState }) {
  const remove = async (): Promise<boolean> => {
    const ok = await d.removeKey();
    if (ok) entry.focusHeading();
    return ok;
  };
  return (
    <ConfirmRemove
      action="Remove"
      subject="TypeSafe key"
      question="Remove TypeSafe key?"
      groupLabel="Confirm removing the TypeSafe key"
      onConfirm={remove}
    />
  );
}

function TypeSafeActions({ d, on, entry }: { d: Decisions; on: boolean; entry: KeyEntryState }) {
  const label = on ? 'Replace key' : 'Add key';
  return (
    <>
      <KeyOpener
        entry={entry}
        {...{ label, detailId: DETAIL_ID, primary: !on }}
        subject="TypeSafe"
      />
      {on && <RemoveKey d={d} entry={entry} />}
    </>
  );
}

function TypeSafeEntry({ d, on, entry }: { d: Decisions; on: boolean; entry: KeyEntryState }) {
  return (
    <KeyEntry
      id={KEY_ID}
      label={on ? 'New TypeSafe API key' : 'TypeSafe API key'}
      error={d.keyError}
      busy={d.keyBusy}
      onSave={d.saveKey}
      onDone={entry.done}
      onCancel={entry.cancel}
    />
  );
}

function TypeSafeKey({ d, on }: { d: Decisions; on: boolean }) {
  const entry = useKeyEntry();
  const text = on ? 'Connected' : 'Not connected';
  return (
    <KeyRow
      name="TypeSafe"
      headingRef={entry.heading}
      status={
        <RowStatus tone={on ? 'positive' : 'muted'} icon={on ? 'check' : 'dash'} text={text} />
      }
      actions={<TypeSafeActions {...{ d, on, entry }} />}
      detailId={DETAIL_ID}
      detail={entry.open ? <TypeSafeEntry {...{ d, on, entry }} /> : undefined}
    />
  );
}

function DeciderNote({ openrouter }: { openrouter: boolean }) {
  return (
    <>
      <p className="settings-help">
        The decider can be a chat model from any provider connected in Model providers (Anthropic,
        OpenAI, OpenRouter or Google Gemini), TypeSafe with its own key, or Jev through OpenRouter,
        which uses your OpenRouter key and needs no key here.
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
