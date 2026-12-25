import type { FormEvent } from 'react';
import type { DecisionSource, ModelTier, ModelTierStatus } from '@magnet/api-contract';
import {
  choiceSource,
  emptyChoice,
  modelChoice,
  type Choice,
  type SavedChoice,
} from './choiceSource';
import { Combobox } from './Combobox';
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
const NO_DECIDER = emptyChoice('None (use rule)');
const NOT_SET = emptyChoice('Not set');
const ALLOW_HELP = 'A sub-agent may run on a pricier model than its parent.';

interface PickerProps {
  id: string;
  label: string;
  value: string;
  choices: Choice[];
  saved: SavedChoice & { status?: ModelTierStatus };
  disabled: boolean;
  onChange: (value: string) => void;
}

function Warning({ id, status }: { id: string; status: Exclude<ModelTierStatus, 'ok'> }) {
  return (
    <p id={id} className="provider-warning">
      {NOT_OK[status]}
    </p>
  );
}

function Picker(props: PickerProps) {
  const { id, label, value, choices, saved, disabled, onChange } = props;
  const source = choiceSource(choices, saved);
  const status = saved.status;
  const warn = status && status !== 'ok' && value === saved.value ? status : undefined;
  const describedBy = warn ? `${id}-warning` : undefined;
  return (
    <>
      <Combobox dropdown {...{ id, label, source, value, disabled, describedBy, onChange }} />
      {warn && <Warning id={`${id}-warning`} status={warn} />}
    </>
  );
}

function DeciderPicker({ d, data }: { d: Decisions; data: DecisionsData }) {
  const choices = data.deciders.map((m) => modelChoice(deciderValue(m), SOURCE_LABEL[m.source], m));
  const current = data.routing.decider;
  const saved = current
    ? { value: deciderValue(current), label: current.model ?? SOURCE_LABEL[current.source] }
    : { value: '', label: '' };
  return (
    <Picker
      id="decider-select"
      label="Decider"
      value={d.draft.decider}
      choices={[NO_DECIDER, ...choices]}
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
  const choices = models.map((m) => modelChoice(pinValue(m.provider, m.model), m.provider, m));
  const saved = choice
    ? { value: pinValue(choice.provider, choice.model), label: choice.model, status: choice.status }
    : { value: '', label: '' };
  return (
    <Picker
      id={`tier-${tier}-select`}
      label={TIER_LABEL[tier]}
      value={d.draft.tiers[tier] ?? ''}
      choices={[NOT_SET, ...choices]}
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

export interface RoutingFormProps {
  d: Decisions;
  data: DecisionsData;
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
