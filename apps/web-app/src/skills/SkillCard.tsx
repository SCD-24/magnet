import { builtinSkill } from '@magnet/api-contract/skills';
import { useRef, type ReactNode } from 'react';
import { isUnauthorized } from '../api';
import { Switch } from '../routines/Switch';
import { SkillReach, type SkillReachContext } from './SkillReach';
import type { SkillItem } from './skillsApi';

const DEFAULT_LABEL = 'On by default';
const RESET_DEFAULT_LABEL = "Use the skill's own default";
const DEFAULT_HELP =
  'Applies to every agent that has no setting of its own for this skill, existing agents included.';

export interface SkillDefaultContext {
  setDefault: (key: string, enabled: boolean) => Promise<void>;
  clearDefault: (key: string) => Promise<void>;
  onStatus: (text: string) => void;
}

export interface SkillCardProps {
  skill: SkillItem;
  onEdit: () => void;
  onRemove: () => void;
  onHistory?: () => void;
  history?: ReactNode;
  reach?: SkillReachContext;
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

function RemoveButton({ skill, onRemove }: Pick<SkillCardProps, 'skill' | 'onRemove'>) {
  if (skill.builtin && !skill.customized) return null;
  return (
    <button type="button" className="button button-sm" onClick={onRemove}>
      {skill.builtin ? 'Reset to default' : 'Delete'}
    </button>
  );
}

function naturalDefault(skill: SkillItem): boolean {
  return !skill.builtin || !builtinSkill(skill.key)?.optIn;
}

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

function Details({ skill, reach, defaults }: Pick<SkillCardProps, 'skill' | 'reach' | 'defaults'>) {
  return (
    <>
      <p className="system-description">{skill.description}</p>
      <SkillReach skill={skill} reach={reach} />
      {defaults && <DefaultSwitch skill={skill} defaults={defaults} />}
    </>
  );
}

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
