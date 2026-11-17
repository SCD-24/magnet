import { builtinSkill } from '@magnet/api-contract/skills';
import { useRef, type ReactNode } from 'react';
import { isUnauthorized } from '../api';
import { Switch } from '../routines/Switch';
import { SkillReach, type SkillReachContext } from './SkillReach';
import type { SkillItem } from './skillsApi';

/** Label of the switch that sets whether a skill is on by default. */
const DEFAULT_LABEL = 'On by default';
/** Label of the button that drops the user's default of a skill. */
const RESET_DEFAULT_LABEL = "Use the skill's own default";
/** Help under the default switch: who the default reaches. */
const DEFAULT_HELP =
  'Applies to every agent that has no setting of its own for this skill, existing agents included.';

/** What a skill's 'On by default' switch needs from the page. */
export interface SkillDefaultContext {
  /** Saves whether the skill is on by default. */
  setDefault: (key: string, enabled: boolean) => Promise<void>;
  /** Drops the user's default, so the skill's own default applies again. */
  clearDefault: (key: string) => Promise<void>;
  /** Shows a line in the page's status. */
  onStatus: (text: string) => void;
}

/** Props of SkillCard. */
export interface SkillCardProps {
  skill: SkillItem;
  onEdit: () => void;
  /** Resets a built-in skill, or deletes one of the user's own (after confirmation). */
  onRemove: () => void;
  /** Opens the skill's history; without it the card has no History button. */
  onHistory?: () => void;
  /** The open history, shown under the actions. */
  history?: ReactNode;
  /** Makes a scoped skill available to all agents; without it the scope badge has no button. */
  reach?: SkillReachContext;
  /** The default calls; without them the card has no 'On by default' switch. */
  defaults?: SkillDefaultContext;
}

function Badges({ skill }: { skill: SkillItem }) {
  if (!skill.builtin) return null;
  return (
    <>
      <span className="system-badge">Built-in</span>
      {skill.customized && <span className="system-badge">Customized</span>}
    </>
  );
}

/** Reset to default for a customized built-in, Delete for one of the user's own, else nothing. */
function RemoveButton({ skill, onRemove }: Pick<SkillCardProps, 'skill' | 'onRemove'>) {
  if (skill.builtin && !skill.customized) return null;
  return (
    <button type="button" className="button button-sm" onClick={onRemove}>
      {skill.builtin ? 'Reset to default' : 'Delete'}
    </button>
  );
}

/**
 * The skill's own default: on for a custom skill, and for a built-in one unless it is opt-in. A
 * key the built-in list does not know counts as not opt-in.
 */
function naturalDefault(skill: SkillItem): boolean {
  return !skill.builtin || !builtinSkill(skill.key)?.optIn;
}

/** Runs one default change and reports it, or its failure, in the page's status. */
async function changeDefault(
  defaults: SkillDefaultContext,
  change: () => Promise<void>,
  text: string,
  name: string,
): Promise<void> {
  try {
    await change();
    defaults.onStatus(text);
  } catch (error) {
    if (!isUnauthorized(error))
      defaults.onStatus(`Could not change the default of ${name}. Try again.`);
  }
}

/**
 * The 'On by default' switch and, when the user's default differs from the skill's own, the
 * button that drops it. A saved default equal to the skill's own shows no such button, since the
 * answer does not tell it apart from no saved default.
 */
function DefaultSwitch({ skill, defaults }: { skill: SkillItem; defaults: SkillDefaultContext }) {
  const natural = naturalDefault(skill);
  const on = skill.defaultEnabled ?? natural;
  const { toggle, reset } = useDefaultChanges(skill, defaults);
  return (
    <>
      <div className="app-actions">
        <Switch checked={on} label={DEFAULT_LABEL} onChange={(next) => void toggle(next)} />
        <span aria-hidden="true">{DEFAULT_LABEL}</span>
        {on !== natural && (
          <button type="button" className="button button-sm" onClick={() => void reset()}>
            {RESET_DEFAULT_LABEL}
          </button>
        )}
      </div>
      <p className="settings-help">{DEFAULT_HELP}</p>
    </>
  );
}

/** Set and clear of one skill's default; a second change while one runs is ignored. */
function useDefaultChanges(skill: SkillItem, defaults: SkillDefaultContext) {
  const busy = useRef(false);
  const run = async (change: () => Promise<void>, text: string): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    await changeDefault(defaults, change, text, skill.name);
    busy.current = false;
  };
  const toggle = (next: boolean): Promise<void> =>
    run(
      () => defaults.setDefault(skill.key, next),
      `${skill.name} is ${next ? 'on' : 'off'} by default.`,
    );
  const reset = (): Promise<void> =>
    run(() => defaults.clearDefault(skill.key), `${skill.name} is back to its own default.`);
  return { toggle, reset };
}

/** The description, the scope badge and reach button of a scoped skill, and the default switch. */
function Details({ skill, reach, defaults }: Pick<SkillCardProps, 'skill' | 'reach' | 'defaults'>) {
  return (
    <>
      <p className="system-description">{skill.description}</p>
      <SkillReach skill={skill} reach={reach} />
      {defaults && <DefaultSwitch skill={skill} defaults={defaults} />}
    </>
  );
}

/** Edit, History when the client supports it, and Reset to default or Delete. */
function Actions({ skill, onEdit, onRemove, onHistory }: SkillCardProps) {
  return (
    <div className="app-actions">
      <button type="button" className="button button-sm" onClick={onEdit}>
        Edit
      </button>
      {onHistory && (
        <button type="button" className="button button-sm" onClick={onHistory}>
          History
        </button>
      )}
      <RemoveButton skill={skill} onRemove={onRemove} />
    </div>
  );
}

/**
 * Card of one skill: name, badges, description and its actions.
 * @param props - the skill, its edit, remove and history actions, the open history, and the
 * reach and default wiring.
 * @returns the card.
 */
export function SkillCard(props: SkillCardProps) {
  const { skill, history } = props;
  const headingId = `skill-${skill.key}`;
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h3 id={headingId} className="system-card-title">
          {skill.name} <Badges skill={skill} />
        </h3>
        <Details skill={skill} reach={props.reach} defaults={props.defaults} />
        <Actions {...props} />
        {history}
      </section>
    </li>
  );
}
