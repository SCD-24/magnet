import { useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import type { Agent, Api } from '../api';
import { ConfirmDeleteDialog } from '../chat/ConfirmDeleteDialog';
import { formatHandle } from '../chat/handle';
import type { AgentTemplatesApi } from '../agentsPage/agentTemplatesApi';
import { useAgentTemplates } from '../agentsPage/useAgentTemplates';
import { ProviderModelPicker } from '../settings/ProviderModelPicker';
import { defaultModelValue, useNewAgentForm, type NewAgentForm } from './useNewAgentForm';
import { HANDLE_MAX, TITLE_MAX } from './agentHandle';
import { DelegatePicker, delegateOptions } from './DelegatesSection';
import { startOptions } from './agentRoles';
import { RoleField, type RoleFieldProps } from './NewAgentRoleField';
import { NewAgentSetupPreview } from './NewAgentSetupPreview';
import { OwnedHandleActions, type OwnedHandleActionsProps } from './OwnedHandleActions';
import { ownAgentsOf } from './ownAgents';

const HANDLE_ERROR_ID = 'new-agent-handle-error';
const HANDLE_HELP_ID = 'new-agent-handle-help';
const FORM_ERROR_ID = 'new-agent-error';
const HANDLE_SLACK = 8;
const NONE: ReadonlySet<string> = new Set();

export interface NewAgentModalProps {
  api: Api;
  agents: readonly Agent[];
  archivedAgents?: readonly Agent[];
  hiddenIds?: ReadonlySet<string>;
  onUnauthorized: () => void;
  onPlaced: (agent: Agent) => void;
  onRemoved: (id: string) => void;
  onOpenAgent: (id: string) => void;
  onClose: () => void;
  onCreated: (agent: Agent) => void;
  templates?: AgentTemplatesApi;
  initialTemplate?: string;
}

function HandleHints({ error }: { error: string }) {
  return (
    <>
      <p id={HANDLE_HELP_ID} className="settings-help">
        Lowercase letters, digits and hyphens, 3-32 characters.
      </p>
      <p id={HANDLE_ERROR_ID} role="alert" className="field-error">
        {error}
      </p>
    </>
  );
}

type OwnedProps = Omit<OwnedHandleActionsProps, 'entry'>;

function OwnedActions({ form, owned }: { form: NewAgentForm; owned: OwnedProps }) {
  if (!form.ownMatch) return null;
  return <OwnedHandleActions entry={form.ownMatch} {...owned} />;
}

function HandleField({ form }: { form: NewAgentForm }) {
  const describedBy = form.handleError ? `${HANDLE_ERROR_ID} ${HANDLE_HELP_ID}` : HANDLE_HELP_ID;
  return (
    <div className="field">
      <label htmlFor="new-agent-handle">Handle</label>
      <input
        id="new-agent-handle"
        type="text"
        value={form.handle}
        maxLength={HANDLE_MAX + HANDLE_SLACK}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        disabled={form.submitting}
        aria-invalid={form.handleError ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => form.setHandle(event.target.value)}
      />
      <HandleHints error={form.handleError} />
    </div>
  );
}

function TitleField({ form }: { form: NewAgentForm }) {
  return (
    <div className="field">
      <label htmlFor="new-agent-title">Title (optional)</label>
      <input
        id="new-agent-title"
        type="text"
        value={form.title}
        maxLength={TITLE_MAX}
        autoComplete="off"
        disabled={form.submitting}
        onChange={(event) => form.setTitle(event.target.value)}
      />
    </div>
  );
}

function ModelField({ form }: { form: NewAgentForm }) {
  const { catalog } = form;
  if (catalog.models === null) {
    return (
      <p className="settings-help" role="status">
        {catalog.failed
          ? 'Could not load models. The platform default will be used.'
          : 'Loading models…'}
      </p>
    );
  }
  return (
    <ProviderModelPicker
      id="new-agent-model"
      providerName="Provider"
      modelName="Model"
      emptyLabel="Platform default (not pinned)"
      missing="unavailable"
      models={catalog.models}
      value={form.model}
      saved={defaultModelValue(catalog)}
      disabled={form.submitting}
      onChange={form.setModel}
    />
  );
}

function DelegatesField({ form, agents }: { form: NewAgentForm; agents: readonly Agent[] }) {
  if (!form.coordinator) return null;
  return (
    <DelegatePicker
      idPrefix="new-agent-delegates"
      options={delegateOptions(agents, null)}
      selected={form.delegates}
      disabled={form.submitting || form.createdAgent !== null}
      onChange={form.setDelegates}
    />
  );
}

function Actions({ form, onClose }: { form: NewAgentForm; onClose: () => void }) {
  if (form.createdAgent) {
    return (
      <div className="new-agent-actions">
        <button type="button" className="button button-primary" onClick={form.finish}>
          Open agent
        </button>
      </div>
    );
  }
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={!form.valid}>
        {form.submitting ? 'Creating…' : 'Create'}
      </button>
    </div>
  );
}

interface FormViewProps extends RoleFieldProps {
  agents: readonly Agent[];
  owned: OwnedProps;
  onClose: () => void;
}

function NewAgentFormView({ form, agents, owned, onClose, ...cards }: FormViewProps) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    form.submit();
  };
  return (
    <form className="new-agent" onSubmit={submit} aria-busy={form.submitting}>
      <RoleField form={form} {...cards} />
      <NewAgentSetupPreview setup={form.setup} />
      <HandleField form={form} />
      <OwnedActions form={form} owned={owned} />
      <TitleField form={form} />
      <ModelField form={form} />
      <DelegatesField form={form} agents={agents} />
      <p id={FORM_ERROR_ID} role="alert" className="field-error">
        {form.error}
      </p>
      <Actions form={form} onClose={onClose} />
    </form>
  );
}

interface DeleteOwnedProps {
  api: Api;
  agent: Agent;
  onUnauthorized: () => void;
  onClose: () => void;
  onDeleted: () => void;
}

function DeleteOwned({ api, agent, onUnauthorized, onClose, onDeleted }: DeleteOwnedProps) {
  const handle = formatHandle(agent.handle);
  return (
    <ConfirmDeleteDialog
      title="Delete agent permanently"
      name={handle}
      description={`This permanently deletes ${handle} with its conversations, routines, files and settings, so the handle can be used again. Messages it posted in rooms stay. This cannot be undone.`}
      confirmLabel="Delete agent"
      remove={() => api.deleteAgentPermanently(agent.id)}
      onUnauthorized={onUnauthorized}
      onClose={onClose}
      onDeleted={onDeleted}
    />
  );
}

function useOwned(props: NewAgentModalProps, form: NewAgentForm) {
  const [deleting, setDeleting] = useState<Agent | undefined>(undefined);
  const [afterDelete, setAfterDelete] = useState(false);
  const { api, onUnauthorized, onPlaced, onOpenAgent, onRemoved } = props;
  const owned: OwnedProps = {
    api,
    onUnauthorized,
    onPlaced,
    onOpenAgent,
    onAskDelete: setDeleting,
  };
  const cancelDelete = (): void => setDeleting(undefined);
  const deleted = (): void => {
    if (deleting) onRemoved(deleting.id);
    form.clearTaken();
    setAfterDelete(true);
    cancelDelete();
  };
  return { owned, deleting, afterDelete, cancelDelete, deleted };
}

function useDefinitionsForm(props: NewAgentModalProps) {
  const { api, agents, archivedAgents = [], hiddenIds, onUnauthorized, onCreated } = props;
  const definitions = useAgentTemplates(props.templates, onUnauthorized);
  const options = startOptions(definitions.templates);
  const ownAgents = ownAgentsOf(agents, archivedAgents, hiddenIds ?? NONE);
  const initialChoice = props.initialTemplate;
  const deps = { api, ownAgents, onUnauthorized, onCreated, options, initialChoice };
  return { definitions, options, form: useNewAgentForm(deps) };
}

export function NewAgentModal(props: NewAgentModalProps) {
  const { api, agents, onUnauthorized, onClose } = props;
  const cards = useDefinitionsForm(props);
  const { form } = cards;
  const { owned, deleting, afterDelete, cancelDelete, deleted } = useOwned(props, form);
  const close = form.createdAgent ? form.finish : onClose;
  if (deleting) {
    const delProps = { api, agent: deleting, onUnauthorized, onClose: cancelDelete };
    return <DeleteOwned {...delProps} onDeleted={deleted} />;
  }
  return (
    <SettingsModal
      title="New agent"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={afterDelete ? '#new-agent-handle' : '[role="radio"]'}
      onClose={close}
    >
      <NewAgentFormView {...cards} agents={agents} owned={owned} onClose={close} />
    </SettingsModal>
  );
}
