import { useState, type FormEvent } from 'react';
import type { Room } from '@magnet/api-contract';
import { ApiError, describeApiError, type Agent, type Api } from '../api';
import { SettingsModal } from '../account/SettingsModal';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';

/** Longest room title and largest member count the Platform accepts. */
const TITLE_MAX = 80;
const MEMBERS_MAX = 8;
const ERROR_ID = 'create-room-error';
const MEMBERS_HINT_ID = 'create-room-members-hint';

/** Props of CreateRoomDialog. */
export interface CreateRoomDialogProps {
  api: Api;
  agents: Agent[];
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called with the new room once the Platform has created it. */
  onCreated: (room: Room) => void;
}

function useFields(agents: Agent[]) {
  const [title, setTitle] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [lead, setLead] = useState('');
  const members = agents.filter((agent) => selected.includes(agent.id));
  const valid = title.trim() !== '' && members.length >= 1 && members.length <= MEMBERS_MAX;
  const toggle = (id: string): void => {
    const next = selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
    setSelected(next);
    if (lead === id && !next.includes(id)) setLead('');
  };
  return { title, setTitle, selected, toggle, lead, setLead, members, valid };
}

type Fields = ReturnType<typeof useFields>;

function useSubmit(props: CreateRoomDialogProps, fields: Fields) {
  const { api, onUnauthorized, onCreated } = props;
  const { title, members, lead, valid } = fields;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const submit = (): void => {
    if (!valid || submitting) return;
    setSubmitting(true);
    setError('');
    const input = { title: title.trim(), agent_ids: members.map((agent) => agent.id) };
    api
      .createRoom(lead ? { ...input, lead_agent_id: lead } : input)
      .then(onCreated, (e: unknown) => {
        setSubmitting(false);
        if (e instanceof ApiError && e.code === 'unauthorized') onUnauthorized();
        else setError(describeApiError(e));
      });
  };
  return { submitting, error, submit };
}

function useCreateRoom(props: CreateRoomDialogProps) {
  const fields = useFields(props.agents);
  const { submit, ...rest } = useSubmit(props, fields);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    submit();
  };
  return { ...fields, ...rest, onSubmit };
}

type Form = ReturnType<typeof useCreateRoom>;

function MemberOption({ agent, form }: { agent: Agent; form: Form }) {
  const checked = form.selected.includes(agent.id);
  const full = !checked && form.selected.length >= MEMBERS_MAX;
  return (
    <label className="create-room-member">
      <input
        type="checkbox"
        checked={checked}
        disabled={form.submitting || full}
        aria-describedby={MEMBERS_HINT_ID}
        onChange={() => form.toggle(agent.id)}
      />
      <AgentAvatar agent={agent} />
      <span className="create-room-member-name">{formatHandle(agent.handle)}</span>
    </label>
  );
}

function TitleField({ form }: { form: Form }) {
  return (
    <div className="field">
      <label htmlFor="create-room-title">Title</label>
      <input
        id="create-room-title"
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

function MembersField({ form, agents }: { form: Form; agents: Agent[] }) {
  return (
    <fieldset className="create-room-members">
      <legend className="new-agent-label">Members</legend>
      <p id={MEMBERS_HINT_ID} className="settings-help">
        Choose 1 to {MEMBERS_MAX} agents. {form.selected.length} selected.
      </p>
      {agents.map((agent) => (
        <MemberOption key={agent.id} agent={agent} form={form} />
      ))}
    </fieldset>
  );
}

function LeadField({ form }: { form: Form }) {
  return (
    <div className="field">
      <label htmlFor="create-room-lead">Lead (optional)</label>
      <select
        id="create-room-lead"
        value={form.lead}
        disabled={form.submitting || form.members.length === 0}
        onChange={(event) => form.setLead(event.target.value)}
      >
        <option value="">No lead</option>
        {form.members.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {formatHandle(agent.handle)}
          </option>
        ))}
      </select>
    </div>
  );
}

function Actions({ form, onClose }: { form: Form; onClose: () => void }) {
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button
        type="submit"
        className="button button-primary"
        disabled={!form.valid || form.submitting}
      >
        {form.submitting ? 'Creating…' : 'Create room'}
      </button>
    </div>
  );
}

/**
 * Modal that creates a room from a title, 1 to 8 member agents and an optional lead (one of the
 * members). The lead picker offers only the chosen members.
 * @param props - backend client, the agents to choose from and the close/created callbacks.
 * @returns the modal.
 */
export function CreateRoomDialog(props: CreateRoomDialogProps) {
  const form = useCreateRoom(props);
  return (
    <SettingsModal
      title="New room"
      closeLabel="Close"
      className="new-agent-modal create-room-modal"
      initialFocus="#create-room-title"
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={form.onSubmit} aria-busy={form.submitting}>
        <TitleField form={form} />
        <MembersField form={form} agents={props.agents} />
        <LeadField form={form} />
        <p id={ERROR_ID} role="alert" className="field-error">
          {form.error}
        </p>
        <Actions form={form} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
