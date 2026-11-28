import { SETUP_DESCRIPTION_MAX, SETUP_TITLE_MAX } from '@magnet/api-contract/setups';
import { useId, useState, type FormEvent } from 'react';
import { formatHandle } from '../chat/handle';
import type { AgentSetupState, SetupItem, SetupPreview } from './setupsApi';
import { useSetup, type SetupSectionState, type UseSetupProps } from './useSetup';

/** Props of SetupSection. */
export type SetupSectionProps = UseSetupProps;

type Addition = SetupPreview['adds'][number];

/** One tool's actions as a line, e.g. `files: read, write`. */
function additionText(addition: Addition): string {
  return `${addition.tool_id}: ${addition.actions.join(', ')}`;
}

function subAgentsText(subAgents: boolean): string {
  return subAgents ? 'It may use sub-agents.' : 'It does not use sub-agents.';
}

function Current({ section, state }: { section: SetupSectionState; state: AgentSetupState }) {
  return (
    <>
      <p className="settings-help">{`Current setup: ${state.title}. ${subAgentsText(state.subAgents)}`}</p>
      {state.key !== null && (
        <button
          type="button"
          className="button button-sm"
          disabled={section.busy}
          onClick={section.remove}
        >
          Remove setup
        </button>
      )}
    </>
  );
}

/** Remove setup's stale skills with no setup recorded; else re-apply the recorded one, if listed. */
function StaleAction({ section, state }: { section: SetupSectionState; state: AgentSetupState }) {
  const general = state.key === null;
  if (!general && !section.setups?.some((setup) => setup.key === state.key)) return null;
  return (
    <button
      type="button"
      className="button button-sm"
      disabled={section.busy}
      onClick={general ? section.remove : section.reapply}
    >
      {general ? 'Remove them' : 'Re-apply to remove them'}
    </button>
  );
}

/**
 * Skills a former setup left on. With no setup recorded they are offered for removal; with a
 * listed setup recorded, re-applying it removes them; otherwise they are only named.
 */
function Stale({ section, state }: { section: SetupSectionState; state: AgentSetupState }) {
  const skills = state.staleSkills ?? [];
  if (skills.length === 0) return null;
  return (
    <div>
      <p className="settings-help">{`A former setup left these skills on: ${skills.join(', ')}.`}</p>
      <StaleAction section={section} state={state} />
    </div>
  );
}

function Pending({ section, state }: { section: SetupSectionState; state: AgentSetupState }) {
  if (state.pendingSkills.length === 0) return null;
  return (
    <div>
      <p className="settings-help">{`These skills are not switched on yet: ${state.pendingSkills.join(', ')}.`}</p>
      <button
        type="button"
        className="button button-sm"
        disabled={section.busy}
        onClick={section.reapply}
      >
        Re-apply
      </button>
    </div>
  );
}

function Picker({ section, setups }: { section: SetupSectionState; setups: SetupItem[] }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>Change setup</label>
      <select
        id={id}
        value={section.picked}
        disabled={section.busy}
        onChange={(event) => section.pick(event.target.value)}
      >
        <option value="">Choose a setup</option>
        {setups.map((setup) => (
          <option key={setup.key} value={setup.key}>
            {setup.title}
          </option>
        ))}
      </select>
    </div>
  );
}

/** A labelled list of tool actions and skills; nothing when both are empty. */
function ChangeList({
  label,
  tools,
  skills,
}: {
  label: string;
  tools: Addition[];
  skills: string[];
}) {
  if (tools.length === 0 && skills.length === 0) return null;
  return (
    <>
      <p className="settings-help">{label}</p>
      <ul>
        {tools.map((tool) => (
          <li key={`tool-${tool.tool_id}`}>{additionText(tool)}</li>
        ))}
        {skills.map((skill) => (
          <li key={`skill-${skill}`}>{`Skill: ${skill}`}</li>
        ))}
      </ul>
    </>
  );
}

function Preview({ section }: { section: SetupSectionState }) {
  const { preview } = section;
  if (!preview) return null;
  return (
    <div>
      <ChangeList label="Turns on:" tools={preview.adds} skills={preview.skillsOn} />
      <ChangeList label="Turns off:" tools={preview.removes} skills={preview.skillsOff} />
      <p className="settings-help">{subAgentsText(preview.subAgents)}</p>
      <button
        type="button"
        className="button button-sm"
        disabled={section.busy}
        onClick={section.apply}
      >
        Apply
      </button>
    </div>
  );
}

interface SaveFieldProps {
  id: string;
  label: string;
  value: string;
  max: number;
  onChange: (value: string) => void;
}

function SaveField({ id, label, value, max, onChange }: SaveFieldProps) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        value={value}
        maxLength={max}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function SaveActions({ disabled, onCancel }: { disabled: boolean; onCancel: () => void }) {
  return (
    <div className="app-actions">
      <button type="button" className="button button-sm" onClick={onCancel}>
        Cancel
      </button>
      <button type="submit" className="button button-sm" disabled={disabled}>
        Save
      </button>
    </div>
  );
}

/** The texts of Save as setup and the submit that saves them once. */
function useSaveForm(section: SetupSectionState, onDone: () => void) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const blocked = title.trim() === '' || section.saving;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!blocked) void section.save(title.trim(), description.trim()).then((ok) => ok && onDone());
  };
  return { title, setTitle, description, setDescription, blocked, submit };
}

/** The fields of Save as setup; the form closes once the setup was saved. */
function SaveForm({ section, onDone }: { section: SetupSectionState; onDone: () => void }) {
  const id = useId();
  const form = useSaveForm(section, onDone);
  const { title, setTitle, description, setDescription } = form;
  return (
    <form onSubmit={form.submit} aria-busy={section.saving}>
      <SaveField
        id={`${id}-title`}
        label="Title"
        value={title}
        max={SETUP_TITLE_MAX}
        onChange={setTitle}
      />
      <SaveField
        id={`${id}-description`}
        label="Description (optional)"
        value={description}
        max={SETUP_DESCRIPTION_MAX}
        onChange={setDescription}
      />
      <SaveActions disabled={form.blocked} onCancel={onDone} />
    </form>
  );
}

function SaveAs({ section }: { section: SetupSectionState }) {
  const [open, setOpen] = useState(false);
  if (open) return <SaveForm section={section} onDone={() => setOpen(false)} />;
  return (
    <button type="button" className="button button-sm" onClick={() => setOpen(true)}>
      Save as setup
    </button>
  );
}

function Body({ section, state }: { section: SetupSectionState; state: AgentSetupState | null }) {
  if (!state) return <p className="settings-help">Loading the setup…</p>;
  return (
    <>
      <Current section={section} state={state} />
      <Stale section={section} state={state} />
      <Pending section={section} state={state} />
      {section.setups && <Picker section={section} setups={section.setups} />}
      <Preview section={section} />
      <SaveAs section={section} />
    </>
  );
}

/**
 * Setup of one agent: the current setup and whether it uses sub-agents, a picker whose choice
 * previews what turns on and off before Apply, Remove setup, Re-apply of skills not switched on
 * yet, a notice of skills a former setup left on, and Save as setup. Nothing is shown when the agent's setup cannot be read. Keyed by agent
 * where it is mounted, so switching agents starts fresh.
 * @param props - the setups client, the agent and the callbacks.
 * @returns the section, or null.
 */
export function SetupSection(props: SetupSectionProps) {
  const headingId = useId();
  const section = useSetup(props);
  if (section.hidden) return null;
  return (
    <section className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId} tabIndex={-1} data-panel-section="setup">
        {`Setup for ${formatHandle(props.agent.handle)}`}
      </h3>
      <p className="settings-help">A setup switches on a set of tools and skills for this agent.</p>
      <Body section={section} state={section.state} />
      <p className="settings-status" role={section.notice?.failed ? 'alert' : 'status'}>
        {section.notice?.text}
      </p>
    </section>
  );
}
