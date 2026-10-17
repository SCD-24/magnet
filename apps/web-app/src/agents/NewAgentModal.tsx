import type { FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import type { Agent, Api } from '../api';
import { ModelCombobox } from '../settings/ModelCombobox';
import { defaultModelValue, useNewAgentForm, type NewAgentForm } from './useNewAgentForm';
import { HANDLE_MAX, TITLE_MAX } from './agentHandle';
import { RoleCards } from './RoleCards';

const ROLE_LABEL_ID = 'new-agent-role-label';
const HANDLE_ERROR_ID = 'new-agent-handle-error';
const HANDLE_HELP_ID = 'new-agent-handle-help';
const FORM_ERROR_ID = 'new-agent-error';
/** Extra characters allowed while typing, so a pasted handle shows its length error. */
const HANDLE_SLACK = 8;

/** Props of NewAgentModal. */
export interface NewAgentModalProps {
  api: Api;
  /** Agents that exist already; their handles are rejected as you type. */
  agents: readonly Pick<Agent, 'handle'>[];
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called with the new agent once it was created. */
  onCreated: (agent: Agent) => void;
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
    <ModelCombobox
      id="new-agent-model"
      label="Model"
      models={catalog.models}
      value={form.model}
      savedValue={defaultModelValue(catalog)}
      disabled={form.submitting}
      onChange={form.setModel}
    />
  );
}

function Actions({ form, onClose }: { form: NewAgentForm; onClose: () => void }) {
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

function RoleField({ form }: { form: NewAgentForm }) {
  return (
    <>
      <p id={ROLE_LABEL_ID} className="new-agent-label">
        Role
      </p>
      <RoleCards
        labelledBy={ROLE_LABEL_ID}
        value={form.role}
        disabled={form.submitting}
        onChange={form.pickRole}
      />
    </>
  );
}

function NewAgentFormView({ form, onClose }: { form: NewAgentForm; onClose: () => void }) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    form.submit();
  };
  return (
    <form className="new-agent" onSubmit={submit} aria-busy={form.submitting}>
      <RoleField form={form} />
      <HandleField form={form} />
      <TitleField form={form} />
      <ModelField form={form} />
      <p id={FORM_ERROR_ID} role="alert" className="field-error">
        {form.error}
      </p>
      <Actions form={form} onClose={onClose} />
    </form>
  );
}

/**
 * Single-step modal that creates an agent from a role, handle, optional title and model.
 * @param props - backend client, existing agents and the close/created callbacks.
 * @returns the modal.
 */
export function NewAgentModal(props: NewAgentModalProps) {
  const { api, agents, onUnauthorized, onClose, onCreated } = props;
  const takenHandles = agents.map((a) => a.handle);
  const form = useNewAgentForm({ api, takenHandles, onUnauthorized, onCreated });
  return (
    <SettingsModal
      title="New agent"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus='[role="radio"]'
      onClose={onClose}
    >
      <NewAgentFormView form={form} onClose={onClose} />
    </SettingsModal>
  );
}
