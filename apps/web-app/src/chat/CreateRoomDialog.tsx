import { useRef, useState, type FocusEvent, type FormEvent } from 'react';
import type { Room } from '@magnet/api-contract';
import { describeApiError, isUnauthorized, type Agent, type Api } from '../api';
import { SettingsModal } from '../account/SettingsModal';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { MAX_ROOM_MEMBERS } from './roomMembersModel';
import type { RoomPreset } from './roomPreset';

/** Longest room title the Platform accepts. */
const TITLE_MAX = 80;
/** A room with at least this many agents must have a lead (the Platform enforces it too). */
const LEAD_MIN_MEMBERS = 2;
const ERROR_ID = 'create-room-error';
const MEMBERS_HINT_ID = 'create-room-members-hint';

/** Props of CreateRoomDialog. */
export interface CreateRoomDialogProps {
  api: Api;
  agents: Agent[];
  /** The user's default agent: the preselected lead when it is a member. */
  defaultAgentId?: string;
  /** Title and members the form starts with; nothing is created until Create room. */
  preset?: RoomPreset;
  /**
   * Opens the new-agent dialog; the one-agent hint offers it only when this is given. It gets the
   * form as the user left it, so the caller can reopen the dialog with the new agent added.
   */
  onNewAgent?: (draft: RoomPreset) => void;
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called with the new room once the Platform has created it. */
  onCreated: (room: Room) => void;
}

/**
 * The lead the dialog shows: with 2+ agents a member is required, so a chosen lead that is not
 * selected falls back to the default agent when selected, else the first agent added.
 * @param selected - the selected agent ids, in the order they were added.
 * @param chosen - the lead the user picked, '' when none.
 * @param defaultAgentId - the user's default agent, if any.
 * @returns the lead id, '' for none (only with fewer than 2 agents).
 */
function effectiveLead(selected: string[], chosen: string, defaultAgentId?: string): string {
  if (selected.length < LEAD_MIN_MEMBERS || selected.includes(chosen)) return chosen;
  if (defaultAgentId && selected.includes(defaultAgentId)) return defaultAgentId;
  return selected[0] ?? '';
}

function useFields(agents: Agent[], defaultAgentId?: string, preset?: RoomPreset) {
  const [title, setTitle] = useState(preset?.title ?? '');
  const [selected, setSelected] = useState<string[]>(preset?.agentIds ?? []);
  const [chosen, setLead] = useState('');
  const lead = effectiveLead(selected, chosen, defaultAgentId);
  const members = agents.filter((agent) => selected.includes(agent.id));
  const valid = title.trim() !== '' && members.length >= 1 && members.length <= MAX_ROOM_MEMBERS;
  const toggle = (id: string): void => {
    const next = selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
    setSelected(next);
    if (chosen === id && !next.includes(id)) setLead('');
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
        if (isUnauthorized(e)) onUnauthorized();
        else setError(describeApiError(e));
      });
  };
  return { submitting, error, submit };
}

function useCreateRoom(props: CreateRoomDialogProps) {
  const fields = useFields(props.agents, props.defaultAgentId, props.preset);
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
  const full = !checked && form.selected.length >= MAX_ROOM_MEMBERS;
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

function TitleField({ form, preset }: { form: Form; preset: boolean }) {
  const selected = useRef(false);
  // A prefilled title is selected on the first focus only, so typing replaces it; coming back later keeps the user's text.
  const selectOnce = (event: FocusEvent<HTMLInputElement>): void => {
    if (selected.current) return;
    selected.current = true;
    event.currentTarget.select();
  };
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
        onFocus={preset ? selectOnce : undefined}
        onChange={(event) => form.setTitle(event.target.value)}
      />
    </div>
  );
}

/** Said once when exactly one agent can join: a room needs two to be more than a chat. */
function OneAgentHint(props: {
  form: Form;
  onNewAgent?: (draft: RoomPreset) => void;
  onClose: () => void;
}) {
  const { form, onNewAgent, onClose } = props;
  return (
    <div className="create-room-one-agent">
      <p className="settings-help">Rooms work best with two or more agents.</p>
      {onNewAgent && (
        <button
          type="button"
          className="button"
          onClick={() => {
            onClose();
            onNewAgent({ title: form.title, agentIds: form.selected, resumed: true });
          }}
        >
          New agent
        </button>
      )}
    </div>
  );
}

/** The line under Members: the range, the count, and why no more can be ticked at the limit. */
function membersHelp(selected: number): string {
  const head = 'Choose 1 to ' + MAX_ROOM_MEMBERS + ' agents. ' + selected + ' selected';
  return selected >= MAX_ROOM_MEMBERS ? head + ', the most a room holds.' : head + '.';
}

function MembersField(props: {
  form: Form;
  agents: Agent[];
  onNewAgent?: (draft: RoomPreset) => void;
  onClose: () => void;
}) {
  const { form, agents } = props;
  return (
    <fieldset className="create-room-members">
      <legend className="new-agent-label">Members</legend>
      <p id={MEMBERS_HINT_ID} className="settings-help">
        {membersHelp(form.selected.length)}
      </p>
      {agents.map((agent) => (
        <MemberOption key={agent.id} agent={agent} form={form} />
      ))}
      {agents.filter((agent) => agent.status !== 'archived').length === 1 && (
        <OneAgentHint form={form} onNewAgent={props.onNewAgent} onClose={props.onClose} />
      )}
    </fieldset>
  );
}

/** The lead picker: required with 2+ agents (no 'No lead' then), optional with fewer. */
function LeadField({ form }: { form: Form }) {
  const required = form.members.length >= LEAD_MIN_MEMBERS;
  return (
    <div className="field">
      <label htmlFor="create-room-lead">{required ? 'Lead' : 'Lead (optional)'}</label>
      <select
        id="create-room-lead"
        value={form.lead}
        required={required}
        disabled={form.submitting || form.members.length === 0}
        onChange={(event) => form.setLead(event.target.value)}
      >
        {!required && <option value="">No lead</option>}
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
 * Modal that creates a room from a title, 1 to 8 member agents and a lead (one of the members),
 * optional for 1 agent and required for 2+, where it starts on the default agent when selected,
 * else the first agent added. The lead picker offers only the chosen members.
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
        <TitleField form={form} preset={props.preset !== undefined && !props.preset.resumed} />
        <MembersField form={form} {...props} />
        <LeadField form={form} />
        <p id={ERROR_ID} role="alert" className="field-error">
          {form.error}
        </p>
        <Actions form={form} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
