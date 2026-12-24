import type { FormEvent } from 'react';
import type { Api, ModelProviderStatus } from '../api';
import { usePatchState } from '../settings/usePatchState';
import { useModelProviders } from '../settings/useModelProviders';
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
}

interface DraftProps {
  draft: Draft;
  patch: PatchDraft;
}

function providerHint(rows: ModelProviderStatus[] | null, eligibleCount: number): string | null {
  if (rows === null || eligibleCount > 0) return null;
  const subOnly = rows.some(
    (r) => r.connected && isEmbeddingProvider(r.provider) && r.authKind !== 'api_key',
  );
  if (subOnly) {
    return 'Embeddings require an API key on OpenAI, OpenRouter, or Gemini. Switch to an API key or connect one in Connections.';
  }
  return 'Connect an OpenAI, OpenRouter, or Gemini API key in Connections to choose an embedding model.';
}

function ProviderSelect({ api, onUnauthorized, draft, patch }: DraftProps & ApiProps) {
  const providers = useModelProviders(api, onUnauthorized, noop);
  const eligible = (providers.rows ?? [])
    .filter((r) => r.connected && r.authKind === 'api_key' && isEmbeddingProvider(r.provider))
    .map((r) => r.provider);
  const names: string[] = [...eligible];
  if (draft.provider !== '' && !names.includes(draft.provider)) names.push(draft.provider);
  const hint = providerHint(providers.rows, eligible.length);
  const onChangeProvider = (next: string): void => {
    patch(next === draft.provider ? { provider: next } : { provider: next, model: '' });
  };
  return (
    <div className="field">
      <label htmlFor="search-memory-provider">Provider</label>
      <select
        id="search-memory-provider"
        value={draft.provider}
        aria-describedby={hint !== null ? 'search-memory-provider-hint' : undefined}
        onChange={(event) => onChangeProvider(event.target.value)}
      >
        <option value="">Choose a provider</option>
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      {hint !== null && (
        <p id="search-memory-provider-hint" className="settings-help">
          {hint}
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
  incomplete: boolean;
}

function SaveButton({ disabled, incomplete }: SaveButtonProps) {
  return (
    <div className="settings-actions">
      <button
        type="submit"
        className="button button-primary"
        disabled={disabled}
        aria-describedby={incomplete ? 'search-memory-save-hint' : undefined}
      >
        Save
      </button>
      {incomplete && (
        <p id="search-memory-save-hint" className="settings-help">
          Enter a provider and a model to save.
        </p>
      )}
    </div>
  );
}

function Choices({ api, onUnauthorized, status, retrieval }: FormProps) {
  const [draft, patch] = usePatchState<Draft>(draftOf(status));
  const catalog = useEmbeddingModels(api, onUnauthorized, draft.mode === 'custom');
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void retrieval.save(settingOf(draft));
  };
  return (
    <form onSubmit={submit}>
      <ModeGroup {...{ draft, patch }} deployment={status.deploymentModel} />
      {draft.mode === 'custom' && (
        <>
          <ProviderSelect {...{ api, onUnauthorized, draft, patch }} />
          <EmbeddingModelCombobox
            id="search-memory-model"
            provider={draft.provider}
            value={draft.model}
            models={catalog.models}
            loading={catalog.loading}
            degraded={catalog.degraded}
            onChange={(model) => patch({ model })}
          />
        </>
      )}
      <SaveButton disabled={retrieval.saving || !complete(draft)} incomplete={!complete(draft)} />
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
}

export function RetrievalSection({ api, onUnauthorized }: RetrievalSectionProps) {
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
      <Choices key={status.embedding.version} {...{ api, onUnauthorized, status, retrieval }} />
      <p role="status" aria-live="polite" className="settings-status">
        {retrieval.message}
      </p>
      <IndexStatus status={status} />
    </section>
  );
}
