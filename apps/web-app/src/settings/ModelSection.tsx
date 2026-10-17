import { useCallback, useEffect, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import { formatHandle } from '../chat/handle';
import { ModelCombobox } from './ModelCombobox';
import {
  pinValue,
  useModelEditor,
  useModels,
  type ModelEditor,
  type ModelOptions,
  type Pinned,
} from './useModelPicker';

/** Props of ModelSection. */
export interface ModelSectionProps {
  api: Api;
  agent: Agent;
  onUnauthorized: () => void;
  /** Called with an agent's pin after a save, a stale conflict or a refetch. */
  onAgentChanged?: (agentId: string, next: Pinned) => void;
}

const NO_DEFINITION = "This agent has no definition yet, so its model can't be changed.";
const NO_MODELS = 'No models are available right now. This agent uses the platform default.';
const NOT_LISTED =
  "This model isn't in the current list, so runs for this agent may fail. Choose another model or the platform default.";
const DEFAULT_HELP = 'Choose a model for this agent, or use the platform default.';
const DEGRADED = 'Some models could not be loaded; showing a partial list.';
const CONFIRM_TEXT =
  "This model hasn't been evaluated for this agent. Saving it will run this agent on it without a passing evaluation.";

/** True when the saved pin is unpinned or present in the catalogue. */
function isListed(models: ModelOptions, saved: string): boolean {
  return saved === '' || models.some((m) => pinValue(m.provider, m.model) === saved);
}

interface FormProps {
  editor: ModelEditor;
  models: ModelOptions;
}

/** Help for the combobox; a pinned model is never said to fall back to the default. */
function helpText(models: ModelOptions, editor: ModelEditor): string {
  if (editor.version === null) return NO_DEFINITION;
  if (!isListed(models, editor.saved)) return NOT_LISTED;
  return models.length === 0 ? NO_MODELS : DEFAULT_HELP;
}

/** Labelled Model combobox, tied to the help text and any inline error. */
function ModelField({ editor, models }: FormProps) {
  const describedBy = editor.error ? 'model-error model-help' : 'model-help';
  return (
    <ModelCombobox
      id="model-select"
      label="Model"
      models={models}
      value={editor.draft}
      savedValue={editor.saved}
      disabled={editor.saving}
      invalid={editor.invalid}
      describedBy={describedBy}
      onChange={editor.choose}
    />
  );
}

/** Inline confirm step shown after Save for a pinned model. */
function ConfirmGroup({ editor }: { editor: ModelEditor }) {
  return (
    <div
      role="group"
      aria-labelledby="model-confirm-text"
      className="model-confirm settings-confirm"
    >
      <p id="model-confirm-text" className="settings-help">
        {CONFIRM_TEXT}
      </p>
      <ConfirmActions editor={editor} />
    </div>
  );
}

/** Confirm (focused on mount) and Cancel buttons. */
function ConfirmActions({ editor }: { editor: ModelEditor }) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => confirmRef.current?.focus(), []);
  return (
    <>
      <button
        ref={confirmRef}
        type="button"
        className="button button-primary"
        onClick={editor.confirm}
      >
        Confirm and save
      </button>
      <button type="button" className="button" onClick={editor.cancel}>
        Cancel
      </button>
    </>
  );
}

/** Help text and inline error referenced by the combobox's aria-describedby. */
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
  return (
    <form onSubmit={submit} aria-busy={editor.saving} data-dirty={!unchanged}>
      <ModelField editor={editor} models={models} />
      <FieldNotes editor={editor} models={models} />
      {editor.confirming && <ConfirmGroup editor={editor} />}
      <button
        type="submit"
        className="button button-primary"
        disabled={locked || unchanged || editor.saving || editor.confirming}
      >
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

/** Failure notice with a Retry button. */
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

/** Loading and failure states of the model catalogue. */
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

/** Pins applied by saves, per agent id, kept above the keyed editor. */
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

/** The agent with its applied pin, unless a newer version has since arrived from outside. */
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

/**
 * Model selection for one agent with optimistic versioning and eval-gate feedback.
 * @param props - backend, the agent and unauthorized handler.
 * @returns the section.
 */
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
