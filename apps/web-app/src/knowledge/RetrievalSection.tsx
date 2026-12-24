import { useEffect, useRef, type FormEvent, type MouseEvent } from 'react';
import { EMBEDDING_PROVIDERS } from '@magnet/api-contract/retrieval';
import type { Api, ModelProviderStatus } from '../api';
import { usePatchState } from '../settings/usePatchState';
import { providerLabel } from '../settings/ModelProvidersSection';
import { useModelProviders } from '../settings/useModelProviders';
import { settingsHref } from '../settings/useSettingsRoute';
import { EmbeddingModelCombobox } from './EmbeddingModelCombobox';
import { isEmbeddingProvider } from './embeddingModelsModel';
import type { PutEmbeddingSetting, RetrievalStatus } from './knowledgeApi';
import { useEmbeddingModels } from './useEmbeddingModels';
import { useRetrieval, type Retrieval } from './useRetrieval';

const noop = (): void => undefined;

type Mode = PutEmbeddingSetting['embeddings'];

interface Draft {
  mode: Mode;
  provider: string;
  model: string;
}

type PatchDraft = (change: Partial<Draft>) => void;

function draftOf(status: RetrievalStatus): Draft {
  const { embeddings, provider, model } = status.embedding;
  return { mode: embeddings, provider: provider ?? '', model: model ?? '' };
}

function settingOf(draft: Draft): PutEmbeddingSetting {
  if (draft.mode !== 'custom') return { embeddings: draft.mode };
  return { embeddings: 'custom', provider: draft.provider, model: draft.model.trim() };
}

function complete(draft: Draft): boolean {
  return draft.mode !== 'custom' || (draft.provider !== '' && draft.model.trim() !== '');
}

interface ApiProps {
  api: Api;
  onUnauthorized: () => void;
}

interface ModeRadioProps {
  mode: Mode;
  draft: Draft;
  patch: PatchDraft;
  label: string;
  disabled?: boolean;
  hint?: string;
}

function ModeRadio({ mode, draft, patch, label, disabled, hint }: ModeRadioProps) {
  const hintId = `search-memory-${mode}-hint`;
  return (
    <>
      <label className="settings-radio">
        <input
          type="radio"
          name="search-memory-mode"
          value={mode}
          checked={draft.mode === mode}
          disabled={disabled}
          aria-describedby={hint === undefined ? undefined : hintId}
          onChange={() => patch({ mode })}
        />
        {label}
      </label>
      {hint !== undefined && (
        <p id={hintId} className="settings-help settings-radio-hint">
          {hint}
        </p>
      )}
    </>
  );
}

const NO_DEPLOYMENT_HINT =
  'This deployment has no embedding model. Choose "My own model" to turn on search by meaning.';

interface FormProps extends ApiProps {
  status: RetrievalStatus;
  retrieval: Retrieval;
  providersRev: number;
}

interface DraftProps {
  draft: Draft;
  patch: PatchDraft;
}

interface Hint {
  before: string;
  after: string;
  link: boolean;
}

interface ProviderChoices {
  names: string[];
  unusable: boolean;
  pending: boolean;
  hint: Hint | null;
}

const PROVIDERS_SECTION = 'model-providers';
const PROVIDERS_HEADING = 'providers-heading';
const LOAD_FAILED_HINT: Hint = {
  before: 'Could not load your providers. Try again later.',
  after: '',
  link: false,
};

function joinNames(names: string[], type: 'conjunction' | 'disjunction'): string {
  return new Intl.ListFormat('en-GB', { style: 'long', type }).format(names);
}

function noEligibleHint(rows: ModelProviderStatus[]): Hint {
  const subscribed = rows
    .filter((r) => r.connected && isEmbeddingProvider(r.provider) && r.authKind !== 'api_key')
    .map((r) => providerLabel(r.provider));
  if (subscribed.length === 0) {
    const names = joinNames(EMBEDDING_PROVIDERS.map(providerLabel), 'disjunction');
    return {
      before: `No provider is ready. Add an API key for ${names} in`,
      after: '.',
      link: true,
    };
  }
  const uses =
    subscribed.length === 1 ? 'connection uses a subscription' : 'connections use subscriptions';
  return {
    before: `Embeddings need an API key. Your ${joinNames(subscribed, 'conjunction')} ${uses}. Add an API key in`,
    after: '.',
    link: true,
  };
}

function providerChoices(
  rows: ModelProviderStatus[] | null,
  loadFailed: boolean,
  selected: string,
): ProviderChoices {
  const eligible: string[] = (rows ?? [])
    .filter((r) => r.connected && r.authKind === 'api_key' && isEmbeddingProvider(r.provider))
    .map((r) => r.provider);
  if (rows === null) {
    const hint = loadFailed ? LOAD_FAILED_HINT : null;
    return { names: selected !== '' ? [selected] : [], unusable: false, pending: true, hint };
  }
  const unusable = selected !== '' && !eligible.includes(selected);
  const names = unusable ? [...eligible, selected] : eligible;
  if (unusable) {
    const before = `${providerLabel(selected)} is not connected with an API key. Add one in`;
    return {
      names,
      unusable,
      pending: false,
      hint: { before, after: ', or choose another provider.', link: true },
    };
  }
  const hint = eligible.length === 0 ? noEligibleHint(rows) : null;
  return { names, unusable, pending: false, hint };
}

function jumpToProviders(event: MouseEvent<HTMLAnchorElement>): void {
  const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  if (event.defaultPrevented || event.button !== 0 || modified) return;
  event.preventDefault();
  document.getElementById(PROVIDERS_SECTION)?.scrollIntoView?.({ block: 'start' });
  document.getElementById(PROVIDERS_HEADING)?.focus({ preventScroll: true });
}

function ProviderSelect({ draft, patch, choices }: DraftProps & { choices: ProviderChoices }) {
  const { names, unusable, hint } = choices;
  const onChangeProvider = (next: string): void => {
    patch(next === draft.provider ? { provider: next } : { provider: next, model: '' });
  };
  return (
    <div className="field">
      <label htmlFor="search-memory-provider">Provider</label>
      <select
        id="search-memory-provider"
        value={draft.provider}
        aria-invalid={unusable || undefined}
        aria-describedby={hint !== null ? 'search-memory-provider-hint' : undefined}
        onChange={(event) => onChangeProvider(event.target.value)}
      >
        <option value="">Choose a provider</option>
        {names.map((name) => (
          <option key={name} value={name}>
            {providerLabel(name)}
          </option>
        ))}
      </select>
      {hint !== null && (
        <p id="search-memory-provider-hint" className="settings-help">
          {hint.before}
          {hint.link && (
            <>
              {' '}
              <a href={settingsHref('account', PROVIDERS_SECTION)} onClick={jumpToProviders}>
                Model providers
              </a>
            </>
          )}
          {hint.after}
        </p>
      )}
    </div>
  );
}

function ModeGroup({ draft, patch, deployment }: DraftProps & { deployment: string | null }) {
  const shared = { draft, patch };
  return (
    <fieldset className="settings-fieldset">
      <legend>Search by meaning</legend>
      <ModeRadio {...shared} mode="off" label="Off (keyword search only)" />
      <ModeRadio
        {...shared}
        mode="default"
        label={`Use this deployment's model (${deployment ?? 'none set'})`}
        disabled={deployment === null}
        hint={deployment === null ? NO_DEPLOYMENT_HINT : undefined}
      />
      <ModeRadio {...shared} mode="custom" label="My own model" />
    </fieldset>
  );
}

interface SaveButtonProps {
  disabled: boolean;
  hint: string | null;
}

function saveHint(isComplete: boolean, choices: ProviderChoices): string | null {
  if (!isComplete) return 'Enter a provider and a model to save.';
  if (choices.unusable) return 'Choose a connected provider to save.';
  return choices.pending ? 'Save is available once your providers load.' : null;
}

function SaveButton({ disabled, hint }: SaveButtonProps) {
  return (
    <div className="settings-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={disabled}
        aria-describedby={hint !== null ? 'search-memory-save-hint' : undefined}
      >
        Save
      </button>
      {hint !== null && (
        <p id="search-memory-save-hint" className="settings-help">
          {hint}
        </p>
      )}
    </div>
  );
}

function useRetryOnRev(rev: number, retry: () => void): void {
  const seen = useRef(rev);
  useEffect(() => {
    if (seen.current === rev) return;
    seen.current = rev;
    retry();
  }, [rev, retry]);
}

function Choices({ api, onUnauthorized, status, retrieval, providersRev }: FormProps) {
  const [draft, patch] = usePatchState<Draft>(draftOf(status));
  const catalog = useEmbeddingModels(api, onUnauthorized, draft.mode === 'custom');
  const providers = useModelProviders(api, onUnauthorized, noop);
  useRetryOnRev(providersRev, providers.retry);
  const choices = providerChoices(providers.rows, providers.loadFailed, draft.provider);
  const blocked = (choices.unusable || choices.pending) && draft.mode === 'custom';
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void retrieval.save(settingOf(draft));
  };
  return (
    <form onSubmit={submit}>
      <ModeGroup {...{ draft, patch }} deployment={status.deploymentModel} />
      {draft.mode === 'custom' && (
        <>
          <ProviderSelect {...{ draft, patch, choices }} />
          {draft.provider !== '' && !choices.pending && (
            <EmbeddingModelCombobox
              id="search-memory-model"
              provider={draft.provider}
              unavailable={choices.unusable}
              value={draft.model}
              models={catalog.models}
              loading={catalog.loading}
              degraded={catalog.degraded}
              onChange={(model) => patch({ model })}
            />
          )}
        </>
      )}
      <SaveButton
        disabled={retrieval.saving || !complete(draft) || blocked}
        hint={saveHint(complete(draft), choices)}
      />
    </form>
  );
}

function IndexStatus({ status }: { status: RetrievalStatus }) {
  const { indexed, pending, embedded, effectiveModel } = status;
  const counts = `Indexed: ${indexed.memory} memory, ${indexed.history} history, ${indexed.files} files, ${indexed.skills} skills.`;
  return (
    <p className="settings-help">
      {counts} {pending} waiting.
      {effectiveModel !== null && ` ${embedded} of ${embedded + pending} searchable by meaning.`}
    </p>
  );
}

export interface RetrievalSectionProps {
  api: Api;
  onUnauthorized: () => void;
  providersRev?: number;
}

export function RetrievalSection({ api, onUnauthorized, providersRev = 0 }: RetrievalSectionProps) {
  const retrieval = useRetrieval(api, onUnauthorized);
  const { status } = retrieval;
  if (!status) return null;
  return (
    <section
      id="search-memory"
      className="settings-section"
      aria-labelledby="search-memory-heading"
    >
      <h3 id="search-memory-heading">Search and memory</h3>
      <p className="settings-help">
        Your agents can search what they remember, past conversations, shared files and skills by
        keyword. Search by meaning is off until you turn it on: it sends the text of those items to
        the embedding model you choose.
      </p>
      <Choices
        key={status.embedding.version}
        {...{ api, onUnauthorized, status, retrieval, providersRev }}
      />
      <p role="status" aria-live="polite" className="settings-status">
        {retrieval.message}
      </p>
      <IndexStatus status={status} />
    </section>
  );
}
