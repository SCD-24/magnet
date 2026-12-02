import { useId, useRef, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import { formatHandle } from '../chat/handle';
import { Switch } from '../routines/Switch';
import type { AgentSkillItem, AgentSkillsApi } from '../skills/skillsApi';
import { SectionDisclosure, useDisclosure } from './SectionDisclosure';
import { SearchField } from './SearchField';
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
  const idle = on && (skill.missing ?? []).length > 0;
  const tail = idle ? ', but it will not work until the agent has the tool actions it needs.' : '.';
  return {
    text: `${skill.name} is ${state} for ${formatHandle(agent.handle)}${tail}`,
    failed: false,
  };
}

function failedNotice(skill: AgentSkillItem): Notice {
  return { text: `Could not change ${skill.name}. Try again.`, failed: true };
}

type AgentSkills = ReturnType<typeof useAgentSkills>;

/** The section intro: what the switch does, and what the Needs tools badge means. */
const SKILLS_INTRO =
  'Switch a skill on to let this agent load it, or off to keep the agent from loading it. A skill marked Needs tools is not loaded until the agent has the tool actions it needs.';

/** Skills listed before Show all, and the count from which the search field appears. */
const SHOW_FIRST = 6;

interface SkillRowProps {
  skill: AgentSkillItem;
  open: boolean;
  onOpen: () => void;
  onToggle: (next: boolean) => void;
}

function SkillBadges({ skill }: { skill: AgentSkillItem }) {
  return (
    <>
      {skill.source === 'setup' && <span className="system-badge">from setup</span>}
      {(skill.missing ?? []).length > 0 && <span className="skill-limited">Needs tools</span>}
    </>
  );
}

function SkillRowHead({ skill, open, onOpen, onToggle }: SkillRowProps) {
  return (
    <div className="skill-row-head">
      <Switch checked={skill.enabled} label={'Use ' + skill.name} onChange={onToggle} />
      <button
        type="button"
        className="skill-row-toggle"
        aria-expanded={open}
        aria-controls={'skill-' + skill.key + '-detail'}
        onClick={onOpen}
      >
        <span className="skill-row-name">{skill.name}</span>
        <SkillBadges skill={skill} />
        <span className="disclosure-chevron" aria-hidden="true" />
        <span className="visually-hidden">{', details of ' + skill.name}</span>
      </button>
    </div>
  );
}

function SkillRow(props: SkillRowProps) {
  const { skill, open } = props;
  const missing = skill.missing ?? [];
  const detailId = 'skill-' + skill.key + '-detail';
  return (
    <li className="skill-row" data-open={open}>
      <SkillRowHead {...props} />
      <p className="skill-row-line settings-help">{skill.description}</p>
      {skill.enabled && missing.length > 0 && (
        <p className="skill-row-line settings-help">Not working yet</p>
      )}
      <div id={detailId} className="skill-row-detail" hidden={!open}>
        <p className="settings-help">{skill.description}</p>
        {missing.length > 0 && <p className="settings-help">{missingText(missing)}</p>}
      </div>
    </li>
  );
}

/**
 * Why a skill cannot work: the tool actions it needs that the agent's grants lack. Its switch
 * stays enabled either way, so a skill that needs tools can be switched on or off.
 * Runtime availability, such as the computer being off, is not reflected.
 */
function missingText(missing: string[]): string {
  return `This agent lacks tool actions the skill needs: ${missing.join(', ')}. To add them, apply a setup that includes them in the Setup section above.`;
}

/** The state in a few words: how many skills are on, and how many need tools they lack. */
function summaryOf(skills: readonly AgentSkillItem[]): { summary: string; detail: string } {
  if (skills.length === 0) return { summary: 'No skills', detail: '' };
  const on = skills.filter((s) => s.enabled).length;
  const needTools = skills.filter((s) => (s.missing ?? []).length > 0).length;
  return {
    summary: String(on) + ' on, ' + String(skills.length - on) + ' off',
    detail:
      needTools > 0 ? String(needTools) + (needTools === 1 ? ' needs' : ' need') + ' tools' : '',
  };
}

/** The skills that match the search, and whether the list is cut at SHOW_FIRST. */
function useSkillFilter(skills: AgentSkillItem[]) {
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(false);
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? skills.filter((s) => (s.name + ' ' + s.description).toLowerCase().includes(needle))
    : skills;
  const capped = !needle && !all && matches.length > SHOW_FIRST;
  const shown = capped ? matches.slice(0, SHOW_FIRST) : matches;
  return { query, setQuery, setAll, needle, matches, capped, shown };
}

function SkillItems(props: { shown: AgentSkillItem[]; toggle: AgentSkills['toggle'] }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return (
    <ul className="provider-list skill-list">
      {props.shown.map((skill) => (
        <SkillRow
          key={skill.key}
          skill={skill}
          open={openKey === skill.key}
          onOpen={() => setOpenKey(openKey === skill.key ? null : skill.key)}
          onToggle={(next) => void props.toggle(skill, next)}
        />
      ))}
    </ul>
  );
}

function SkillListFooter({ f }: { f: ReturnType<typeof useSkillFilter> }) {
  return (
    <>
      {f.needle && f.matches.length === 0 && (
        <p className="settings-help" role="status">
          {'No skills match "' + f.query.trim() + '".'}
        </p>
      )}
      {f.capped && (
        <button type="button" className="button button-sm" onClick={() => f.setAll(true)}>
          {'Show all ' + String(f.matches.length)}
        </button>
      )}
    </>
  );
}

function SkillList({
  skills,
  toggle,
}: {
  skills: AgentSkillItem[];
  toggle: AgentSkills['toggle'];
}) {
  const f = useSkillFilter(skills);
  return (
    <>
      {skills.length > SHOW_FIRST && (
        <SearchField
          id="skills-search"
          className="skills-search"
          noun="skills"
          value={f.query}
          onChange={f.setQuery}
        />
      )}
      <SkillItems shown={f.shown} toggle={toggle} />
      <SkillListFooter f={f} />
    </>
  );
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
  if (state.skills.length === 0) {
    return <p className="settings-help">No skills yet. Add one on the Skills page.</p>;
  }
  return <SkillList skills={state.skills} toggle={state.toggle} />;
}

function SkillsContent({
  section,
  state,
}: {
  section: AgentSkillsSectionProps;
  state: AgentSkills;
}) {
  return (
    <>
      <p className="settings-help">{SKILLS_INTRO}</p>
      <div className="skills-permission">
        <SkillsProposeSwitch
          api={section.api}
          agentId={section.agent.id}
          onUnauthorized={section.onUnauthorized}
        />
      </div>
      <Body state={state} />
      <p className="settings-status" role={state.notice?.failed ? 'alert' : 'status'}>
        {state.notice?.text}
      </p>
    </>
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
  const panelId = useId();
  const state = useAgentSkills(props);
  const disclosure = useDisclosure('skills');
  const summary = state.skills ? summaryOf(state.skills) : { summary: 'Loading…', detail: '' };
  return (
    <section className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId} tabIndex={-1} data-panel-section="skills">
        {'Skills for ' + formatHandle(props.agent.handle)}
      </h3>
      <SectionDisclosure
        panelId={panelId}
        label="Skills"
        {...summary}
        open={disclosure.open}
        onToggle={disclosure.toggle}
      >
        <SkillsContent section={props} state={state} />
      </SectionDisclosure>
    </section>
  );
}
