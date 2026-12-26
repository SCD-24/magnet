import { useCallback, useState } from 'react';
import type { Agent, Api } from '../api';
import { formatHandle } from '../chat/handle';
import { isIncomplete } from './modelPin';
import { ProviderModelPicker } from './ProviderModelPicker';
import {
  pinValue,
  useModelEditor,
  useModels,
  type ModelEditor,
  type ModelOptions,
  type Pinned,
} from './useModelPicker';

export interface ModelSectionProps {
  api: Api;
  agent: Agent;
  onUnauthorized: () => void;
  onAgentChanged?: (agentId: string, next: Pinned) => void;
}

const NO_DEFINITION = "This agent has no definition yet, so its model can't be changed.";
const NO_MODELS = 'No models are available right now. This agent uses the platform default.';
const NOT_LISTED =
  "This model isn't in the current list, so runs for this agent may fail. Choose another model or the platform default.";
const DEFAULT_HELP = 'Choose a model for this agent, or use the platform default.';
const DEGRADED = 'Some models could not be loaded; showing a partial list.';

function isListed(models: ModelOptions, saved: string): boolean {
  return saved === '' || models.some((m) => pinValue(m.provider, m.model) === saved);
}

interface FormProps {
  editor: ModelEditor;
  models: ModelOptions;
}

function helpText(models: ModelOptions, editor: ModelEditor): string {
  if (editor.version === null) return NO_DEFINITION;
  if (!isListed(models, editor.saved)) return NOT_LISTED;
  return models.length === 0 ? NO_MODELS : DEFAULT_HELP;
}

function ModelField({ editor, models }: FormProps) {
  return (
    <ProviderModelPicker
      id="model-select"
      providerName="Provider"
      modelName="Model"
      emptyLabel="Platform default (not pinned)"
      missing="unavailable"
      models={models}
      value={editor.draft}
      saved={editor.saved}
      disabled={editor.saving}
      invalid={editor.invalid}
      describedBy="model-help"
      errorId={editor.error ? 'model-error' : undefined}
      onChange={editor.choose}
    />
  );
}

function FieldNotes({ editor, models }: FormProps) {
  return (
    <>
      <p id="model-help" className="settings-help">
        {helpText(models, editor)}
      </p>
      {editor.error && (
        <p id="model-error" className="field-error" role="alert">
          {editor.error}
        </p>
      )}
    </>
  );
}

function ModelForm({ editor, models }: FormProps) {
  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    editor.save();
  };
  const locked = editor.version === null;
  const unchanged = editor.draft === editor.saved;
  const blocked = locked || unchanged || isIncomplete(editor.draft);
  return (
    <form onSubmit={submit} aria-busy={editor.saving} data-dirty={!unchanged}>
      <ModelField editor={editor} models={models} />
      <FieldNotes editor={editor} models={models} />
      <button type="submit" className="button button-primary" disabled={blocked || editor.saving}>
        Save model
      </button>
      <p role="status" className="settings-status">
        {editor.status}
      </p>
    </form>
  );
}

interface EditorProps {
  api: Api;
  agent: Agent;
  models: ModelOptions;
  onUnauthorized: () => void;
  onApplied: (next: Pinned) => void;
}

function ModelEditorForm({ api, agent, models, onUnauthorized, onApplied }: EditorProps) {
  const editor = useModelEditor(api, agent, onUnauthorized, onApplied);
  return <ModelForm editor={editor} models={models} />;
}

function LoadFailed({ retry }: { retry: () => void }) {
  return (
    <div>
      <p className="field-error" role="alert">
        Could not load the available models.
      </p>
      <button type="button" className="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

function CatalogState({ catalog }: { catalog: ReturnType<typeof useModels> }) {
  return (
    <>
      {catalog.failed && <LoadFailed retry={catalog.retry} />}
      {catalog.degraded && !catalog.failed && (
        <p role="status" className="settings-help">
          {DEGRADED}
        </p>
      )}
      {!catalog.failed && !catalog.models && (
        <p role="status" className="settings-status">
          Loading models…
        </p>
      )}
    </>
  );
}

function useApplied(
  onAgentChanged?: ModelSectionProps['onAgentChanged'],
): [Record<string, Pinned>, (id: string, next: Pinned) => void] {
  const [applied, setApplied] = useState<Record<string, Pinned>>({});
  const record = useCallback(
    (id: string, next: Pinned) => {
      setApplied((m) => ({ ...m, [id]: next }));
      onAgentChanged?.(id, next);
    },
    [onAgentChanged],
  );
  return [applied, record];
}

function latestPin(agent: Agent, applied?: Pinned): Agent {
  if (!applied || (applied.version ?? 0) < (agent.version ?? 0)) return agent;
  return { ...agent, ...applied };
}

function Body({ api, agent, onUnauthorized, onAgentChanged }: ModelSectionProps) {
  const catalog = useModels(api, onUnauthorized);
  const [applied, record] = useApplied(onAgentChanged);
  return (
    <>
      <CatalogState catalog={catalog} />
      {catalog.models && (
        <ModelEditorForm
          key={agent.id}
          api={api}
          agent={latestPin(agent, applied[agent.id])}
          models={catalog.models}
          onUnauthorized={onUnauthorized}
          onApplied={(next) => record(agent.id, next)}
        />
      )}
    </>
  );
}

export function ModelSection(props: ModelSectionProps) {
  return (
    <section className="settings-section" aria-labelledby="model-heading">
      <h3 id="model-heading" tabIndex={-1} data-panel-section="model">
        {`Model for ${formatHandle(props.agent.handle)}`}
      </h3>
      <Body {...props} />
    </section>
  );
}
