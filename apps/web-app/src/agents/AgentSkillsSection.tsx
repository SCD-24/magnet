import { useId, useRef, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import { formatHandle } from '../chat/handle';
import { Switch } from '../routines/Switch';
import type { AgentSkillItem, AgentSkillsApi } from '../skills/skillsApi';
import { SkillsProposeSwitch } from './SkillsProposeSwitch';
import { useLoad } from './useLoad';

/** Props of AgentSkillsSection. */
export interface AgentSkillsSectionProps {
  api: AgentSkillsApi & Pick<Api, 'getAgentTools' | 'putAgentTools'>;
  agent: Agent;
  onUnauthorized: () => void;
}

/** Status line of the section: a polite message, or an alert after a failure. */
interface Notice {
  text: string;
  failed: boolean;
}

/** What the user changed on one skill: its switch, and the source the save answered with. */
type Change = Pick<AgentSkillItem, 'enabled'> & Partial<Pick<AgentSkillItem, 'source'>>;

/** The skills with the switches the user changed applied over the loaded ones. */
function applied(skills: AgentSkillItem[], changed: Record<string, Change>): AgentSkillItem[] {
  return skills.map((skill) =>
    skill.key in changed ? { ...skill, ...changed[skill.key] } : skill,
  );
}

/**
 * The agent's skills and the toggle that saves one switch. The list changes at once and reverts
 * when the save fails; a second click on any switch while a save runs is ignored, so the switch
 * stays enabled and keeps its focus.
 */
function useAgentSkills(props: AgentSkillsSectionProps) {
  const { api, agent, onUnauthorized } = props;
  const load = useLoad(() => api.listAgentSkills(agent.id), agent.id, onUnauthorized);
  const [changed, setChanged] = useState<Record<string, Change>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const saving = useRef(false);
  const set = (key: string, change: Change): void =>
    setChanged((all) => ({ ...all, [key]: { ...all[key], ...change } }));
  const toggle = async (skill: AgentSkillItem, next: boolean): Promise<void> => {
    if (saving.current) return;
    saving.current = true;
    set(skill.key, { enabled: next });
    setNotice(null);
    const saved = await saveSwitch(props, skill.key, next);
    set(skill.key, saved ? { enabled: next, source: saved.source } : { enabled: !next });
    setNotice(saved ? savedNotice(skill, next, agent) : failedNotice(skill));
    saving.current = false;
  };
  const skills = load.data ? applied(load.data, changed) : null;
  return { load, skills, notice, toggle };
}

/** Saves one switch; resolves null when the save failed (an expired session is reported). */
async function saveSwitch(
  props: AgentSkillsSectionProps,
  key: string,
  on: boolean,
): Promise<AgentSkillItem | null> {
  try {
    return await props.api.setAgentSkill(props.agent.id, key, on);
  } catch (error) {
    if (isUnauthorized(error)) props.onUnauthorized();
    return null;
  }
}

function savedNotice(skill: AgentSkillItem, on: boolean, agent: Agent): Notice {
  const state = on ? 'on' : 'off';
  return { text: `${skill.name} is ${state} for ${formatHandle(agent.handle)}.`, failed: false };
}

function failedNotice(skill: AgentSkillItem): Notice {
  return { text: `Could not change ${skill.name}. Try again.`, failed: true };
}

type AgentSkills = ReturnType<typeof useAgentSkills>;

function SkillRow({
  skill,
  onToggle,
}: {
  skill: AgentSkillItem;
  onToggle: (next: boolean) => void;
}) {
  const missing = skill.missing ?? [];
  return (
    <li>
      <div className="settings-row">
        <Switch
          checked={skill.enabled}
          label={`Use ${skill.name}`}
          disabled={!skill.enabled && missing.length > 0}
          onChange={onToggle}
        />
        <span aria-hidden="true">{skill.name}</span>
        {skill.source === 'setup' && <span className="system-badge">from setup</span>}
      </div>
      <p className="settings-help">{skill.description}</p>
      {missing.length > 0 && <p className="settings-help">{missingText(missing)}</p>}
    </li>
  );
}

/**
 * Why a skill cannot work: the tool actions it needs that the agent's grants lack. Its switch is
 * disabled only while the skill is off; an on skill can always be switched off.
 * Runtime availability, such as the computer being off, is not reflected.
 */
function missingText(missing: string[]): string {
  return `Needs tool actions this agent is not granted: ${missing.join(', ')}`;
}

function Body({ state }: { state: AgentSkills }) {
  if (state.load.failed) {
    return (
      <div role="alert">
        <p className="settings-help">Could not load the skills.</p>
        <button type="button" className="button button-sm" onClick={state.load.retry}>
          Try again
        </button>
      </div>
    );
  }
  if (!state.skills) return <p className="settings-help">Loading the skills…</p>;
  return (
    <ul className="provider-list">
      {state.skills.map((skill) => (
        <SkillRow
          key={skill.key}
          skill={skill}
          onToggle={(next) => void state.toggle(skill, next)}
        />
      ))}
    </ul>
  );
}

/**
 * Skills of one agent: every skill of the user with a switch that turns it on or off for this
 * agent only. Keyed by agent where it is mounted, so switching agents starts fresh.
 * @param props - the per-agent skills client, the agent and the unauthorized handler.
 * @returns the section.
 */
export function AgentSkillsSection(props: AgentSkillsSectionProps) {
  const headingId = useId();
  const state = useAgentSkills(props);
  return (
    <section className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId} tabIndex={-1} data-panel-section="skills">
        {`Skills for ${formatHandle(props.agent.handle)}`}
      </h3>
      <p className="settings-help">Switch a skill off to keep this agent from loading it.</p>
      <SkillsProposeSwitch
        api={props.api}
        agentId={props.agent.id}
        onUnauthorized={props.onUnauthorized}
      />
      <Body state={state} />
      <p className="settings-status" role={state.notice?.failed ? 'alert' : 'status'}>
        {state.notice?.text}
      </p>
    </section>
  );
}
