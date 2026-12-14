import type { DecisionSource, ModelTier, ModelTierStatus } from '@magnet/api-contract';
import type { FormEvent } from 'react';
import { deciderValue, draftOf, sameDraft, TIERS } from './routingDraft';
import type { Decisions, DecisionsData } from './useDecisions';
import { pinValue, type ModelCatalog, type ModelOptions } from './useModelPicker';

const SOURCE_LABEL: Record<DecisionSource, string> = {
  typesafe: 'TypeSafe',
  openrouter: 'OpenRouter',
  chat: 'Chat model',
};
const TIER_LABEL: Record<ModelTier, string> = {
  fast: 'Fast tier',
  balanced: 'Balanced tier',
  deep: 'Deep tier',
};
const NOT_OK: Record<Exclude<ModelTierStatus, 'ok'>, string> = {
  provider_disconnected: 'Not connected: its provider is not connected.',
  model_unavailable: 'Not connected: this model is no longer offered.',
};
const ALLOW_HELP = 'A sub-agent may run on a pricier model than its parent.';

interface Option {
  value: string;
  label: string;
}

interface PickerProps {
  id: string;
  label: string;
  value: string;
  options: Option[];
  /** The saved choice's value and status; a non-ok status warns while it is still chosen. */
  saved: { value: string; label: string; status?: ModelTierStatus };
  disabled: boolean;
  onChange: (value: string) => void;
}

/** Status warning in words, so it never relies on colour alone. */
function Warning({ id, status }: { id: string; status: Exclude<ModelTierStatus, 'ok'> }) {
  return (
    <p id={id} className="provider-warning">
      {NOT_OK[status]}
    </p>
  );
}

/** The saved choice as a disabled option when the list no longer offers it. */
function SavedOption({ saved, options }: Pick<PickerProps, 'saved' | 'options'>) {
  if (saved.value === '' || options.some((o) => o.value === saved.value)) return null;
  return <option value={saved.value} disabled>{`${saved.label} (not connected)`}</option>;
}

function Options({ options, saved }: Pick<PickerProps, 'saved' | 'options'>) {
  return (
    <>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
      <SavedOption saved={saved} options={options} />
    </>
  );
}

/** A labelled select over `options` only, with the not-connected warning tied to it. */
function Picker(props: PickerProps) {
  const { id, label, value, options, saved } = props;
  const status = saved.status;
  const warn = status && status !== 'ok' && value === saved.value ? status : undefined;
  return (
    <>
      <label className="field" htmlFor={id}>
        {label}
        <select
          id={id}
          value={value}
          disabled={props.disabled}
          aria-describedby={warn ? `${id}-warning` : undefined}
          onChange={(event) => props.onChange(event.target.value)}
        >
          <Options options={options} saved={saved} />
        </select>
      </label>
      {warn && <Warning id={`${id}-warning`} status={warn} />}
    </>
  );
}

function DeciderPicker({ d, data }: { d: Decisions; data: DecisionsData }) {
  const options = data.deciders.map((m) => ({
    value: deciderValue(m),
    label: `${m.display_name} · ${SOURCE_LABEL[m.source]}`,
  }));
  const current = data.routing.decider;
  const saved = current
    ? { value: deciderValue(current), label: current.model ?? SOURCE_LABEL[current.source] }
    : { value: '', label: '' };
  return (
    <Picker
      id="decider-select"
      label="Decider"
      value={d.draft.decider}
      options={[{ value: '', label: 'None (use rule)' }, ...options]}
      saved={{ ...saved, status: current?.status }}
      disabled={d.saving}
      onChange={d.setDecider}
    />
  );
}

interface TierProps {
  d: Decisions;
  data: DecisionsData;
  models: ModelOptions;
  tier: ModelTier;
}

function TierPicker({ d, data, models, tier }: TierProps) {
  const choice = data.routing.tiers[tier];
  const options = models.map((m) => ({
    value: pinValue(m.provider, m.model),
    label: `${m.display_name} · ${m.provider}`,
  }));
  const saved = choice
    ? { value: pinValue(choice.provider, choice.model), label: choice.model, status: choice.status }
    : { value: '', label: '' };
  return (
    <Picker
      id={`tier-${tier}-select`}
      label={TIER_LABEL[tier]}
      value={d.draft.tiers[tier] ?? ''}
      options={[{ value: '', label: 'Not set' }, ...options]}
      saved={saved}
      disabled={d.saving}
      onChange={(value) => d.setTier(tier, value)}
    />
  );
}

function CatalogNote({ catalog }: { catalog: ModelCatalog }) {
  if (catalog.failed) {
    return (
      <div className="settings-actions">
        <p className="field-error">Could not load your models.</p>
        <button type="button" className="button" onClick={catalog.retry}>
          Retry
        </button>
      </div>
    );
  }
  if (!catalog.models) return <p className="settings-help">Loading models…</p>;
  return null;
}

/** Props of RoutingForm. */
export interface RoutingFormProps {
  d: Decisions;
  data: DecisionsData;
  /** The connected providers' models, from the same call the agent model picker uses. */
  catalog: ModelCatalog;
}

function TierPickers({ d, data, catalog }: RoutingFormProps) {
  const models = catalog.models ?? [];
  return (
    <fieldset className="settings-fieldset">
      <legend>Tier models</legend>
      <p className="settings-help">Only models from your connected providers are offered.</p>
      <CatalogNote catalog={catalog} />
      {TIERS.map((tier) => (
        <TierPicker key={tier} {...{ d, data, models, tier }} />
      ))}
    </fieldset>
  );
}

function AllowStronger({ d }: { d: Decisions }) {
  return (
    <>
      <label htmlFor="allow-stronger">
        <input
          id="allow-stronger"
          type="checkbox"
          checked={d.draft.allowStronger}
          disabled={d.saving}
          aria-describedby="allow-stronger-help"
          onChange={(event) => d.setAllowStronger(event.target.checked)}
        />{' '}
        Allow stronger sub-agents
      </label>
      <p id="allow-stronger-help" className="settings-help">
        {ALLOW_HELP}
      </p>
    </>
  );
}

const SAVE_HINT_ID = 'decisions-save-hint';
const SAVE_HINT = 'Change a setting to save.';

/** The submit button; while nothing has changed, a text hint beside it says why it is blocked. */
function SaveButton({ unchanged, saving }: { unchanged: boolean; saving: boolean }) {
  return (
    <div className="settings-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={unchanged || saving}
        aria-describedby={unchanged ? SAVE_HINT_ID : undefined}
      >
        Save decisions
      </button>
      {unchanged && (
        <p id={SAVE_HINT_ID} className="settings-help">
          {SAVE_HINT}
        </p>
      )}
    </div>
  );
}

/**
 * The decider, the three tier models and allow_stronger, saved together.
 * @param props - the decisions state, its loaded data and the model catalogue.
 * @returns the form.
 */
export function RoutingForm({ d, data, catalog }: RoutingFormProps) {
  const unchanged = sameDraft(d.draft, draftOf(data.routing));
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    d.save();
  };
  return (
    <form onSubmit={submit} aria-busy={d.saving}>
      <DeciderPicker d={d} data={data} />
      <TierPickers d={d} data={data} catalog={catalog} />
      <AllowStronger d={d} />
      {d.error && (
        <p id="decisions-error" className="field-error" role="alert">
          {d.error}
        </p>
      )}
      <SaveButton unchanged={unchanged} saving={d.saving} />
    </form>
  );
}
