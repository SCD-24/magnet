import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { Agent, Api } from '../api';
import { OverflowMenu } from '../settings/OverflowMenu';
import { SettingsFilterBar } from '../settings/SettingsFilterBar';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import { settingsHref } from '../settings/useSettingsRoute';
import { SkillCard, type SkillDefaultContext } from './SkillCard';
import {
  matchesFilter,
  matchesSkillQuery,
  matchesStatus,
  SkillFilters,
  type SkillFilter,
  type SkillStatusFilter,
} from './SkillFilters';
import { SkillHistory } from './SkillHistory';
import type { SkillReachContext } from './SkillReach';
import { Dialogs } from './SkillsPageDialogs';
import type {
  SkillDefaultsApi,
  SkillHistoryApi,
  SkillItem,
  SkillReachApi,
  SkillsApi,
} from './skillsApi';
import { LOAD_FAILED, useNoSkillsTool, useSkills, type SkillsState } from './useSkills';

export const SKILLS_INTRO =
  'A skill reaches all your agents unless it is limited to one; switch a skill off for one agent in that agent settings.';
const DEFAULT_HELP =
  'Changing "On by default" applies to every agent that has no setting of its own for that skill, existing agents included.';
export { RESET_DEFAULTS_TEXT } from './SkillsPageDialogs';

export interface SkillsPageProps {
  api: SkillsApi & Partial<SkillHistoryApi & SkillReachApi & SkillDefaultsApi>;
  agentTools: Pick<Api, 'getAgentTools'>;
  agents: Agent[];
  onUnauthorized: () => void;
  onOpenTools?: () => void;
}

type Editing = { skill?: SkillItem } | null;
type Confirming = { skill: SkillItem } | { all: true } | null;

function usePageState() {
  const [editing, setEditing] = useState<Editing>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [status, setStatus] = useState('');
  const [historyKey, setHistoryKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const [filter, setFilter] = useState<SkillFilter>('all');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<SkillStatusFilter>('all');
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusRequest > 0) title.current?.focus();
  }, [focusRequest]);
  const done = (text: string): void => {
    setStatus(text);
    setConfirming(null);
    setFocusRequest((count) => count + 1);
  };
  return {
    ...{ editing, setEditing, confirming, setConfirming, status, setStatus, title, done },
    ...{
      historyKey,
      setHistoryKey,
      filter,
      setFilter,
      query,
      setQuery,
      statusFilter,
      setStatusFilter,
    },
  };
}

export type PageState = ReturnType<typeof usePageState>;

function ToolNote({ onOpenTools }: { onOpenTools?: () => void }) {
  const open = (event: MouseEvent): void => {
    event.preventDefault();
    onOpenTools?.();
  };
  return (
    <p className="system-intro">
      None of your agents has the Skills tool, so they cannot load skills yet.{' '}
      {onOpenTools && (
        <a href={settingsHref('tools')} onClick={open}>
          Open Tools
        </a>
      )}
    </p>
  );
}

function LoadError({ retry }: { retry: () => void }) {
  return (
    <div className="files-error" role="alert">
      <p>{LOAD_FAILED}</p>
      <button type="button" className="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

interface HistoryContext {
  api: SkillHistoryApi;
  onUnauthorized: () => void;
  onRestored: () => void;
}

interface GroupProps {
  heading: string;
  items: SkillItem[];
  empty: string;
  state: PageState;
  history?: HistoryContext;
  reach?: SkillReachContext;
  defaults?: SkillDefaultContext;
}

function historyProps(skill: SkillItem, state: PageState, history?: HistoryContext) {
  if (!history) return {};
  const open = state.historyKey === skill.key;
  return {
    onHistory: () => state.setHistoryKey(open ? null : skill.key),
    history: open && (
      <SkillHistory
        skillKey={skill.key}
        name={skill.name}
        {...history}
        onRestored={() => {
          state.setStatus(`${skill.name} was restored to an earlier version.`);
          history.onRestored();
        }}
        onClose={() => state.setHistoryKey(null)}
      />
    ),
  };
}

function Group({ heading, items, empty, state, history, reach, defaults }: GroupProps) {
  const id = `skills-${heading.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <SettingsSection title={heading} headingId={id}>
      {items.length === 0 && <p className="system-description">{empty}</p>}
      {items.length > 0 && (
        <ul className="agents-page-list settings-card-grid">
          {items.map((skill) => (
            <SkillCard
              key={skill.key}
              skill={skill}
              onEdit={() => state.setEditing({ skill })}
              onRemove={() => state.setConfirming({ skill })}
              reach={reach}
              defaults={defaults}
              {...historyProps(skill, state, history)}
            />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

interface ListsProps {
  skills: SkillsState;
  state: PageState;
  history?: HistoryContext;
  reach?: SkillReachContext;
  defaults?: SkillDefaultContext;
}

function StatusSelect({
  value,
  onChange,
}: {
  value: SkillStatusFilter;
  onChange: (next: SkillStatusFilter) => void;
}) {
  return (
    <label className="agent-sort-label">
      <span className="visually-hidden">Filter skills by state</span>
      <select
        className="input agent-sort-select"
        aria-label="Filter skills by state"
        value={value}
        onChange={(event) => onChange(event.target.value as SkillStatusFilter)}
      >
        <option value="all">All states</option>
        <option value="on">On by default</option>
        <option value="off">Off by default</option>
        <option value="customized">Customized</option>
      </select>
    </label>
  );
}

function skillCounts(skills: SkillItem[]): Record<SkillFilter, number> {
  return {
    all: skills.length,
    builtin: skills.filter((s) => s.builtin).length,
    own: skills.filter((s) => !s.builtin).length,
    scoped: skills.filter((s) => Boolean(s.scope_agent_id)).length,
  };
}

const EMPTY_SKILLS: SkillItem[] = [];

function Lists({ skills, state, history, reach, defaults }: ListsProps) {
  const all = skills.phase === 'ready' ? skills.skills : EMPTY_SKILLS;
  const shown = useMemo(
    () =>
      all.filter(
        (skill) =>
          matchesFilter(skill, state.filter) &&
          matchesStatus(skill, state.statusFilter) &&
          matchesSkillQuery(skill, state.query),
      ),
    [all, state.filter, state.statusFilter, state.query],
  );
  if (skills.phase === 'loading') return <p role="status">Loading the skills…</p>;
  if (skills.phase === 'error') return <LoadError retry={skills.retry} />;
  const builtin = shown.filter((skill) => skill.builtin);
  const own = shown.filter((skill) => !skill.builtin);
  const common = { state, history, reach, defaults };
  const filtered =
    state.query.trim() !== '' || state.filter !== 'all' || state.statusFilter !== 'all';
  return (
    <>
      <SettingsFilterBar
        searchLabel="Search skills"
        searchPlaceholder="Search by name, description, instructions or agent…"
        query={state.query}
        onQueryChange={state.setQuery}
        extra={<StatusSelect value={state.statusFilter} onChange={state.setStatusFilter} />}
        summary={filtered ? `Showing ${shown.length} of ${all.length} skills` : undefined}
      />
      <SkillFilters active={state.filter} onChange={state.setFilter} counts={skillCounts(all)} />
      {builtin.length > 0 && (
        <Group heading="Built-in skills" items={builtin} empty="" {...common} />
      )}
      {(own.length > 0 || state.filter !== 'builtin') && (
        <Group
          heading="Your skills"
          items={own}
          empty={ownEmpty(state.filter, filtered)}
          {...common}
        />
      )}
    </>
  );
}

function ownEmpty(filter: SkillFilter, filtered: boolean): string {
  return filter === 'all' && !filtered
    ? 'You have no skills of your own yet.'
    : 'No skills match this filter.';
}

function PageActions({ state }: { state: PageState }) {
  return (
    <>
      <button type="button" className="button button-primary" onClick={() => state.setEditing({})}>
        Add skill
      </button>
      <OverflowMenu
        label="More skill actions"
        items={[{ key: 'reset', label: 'Reset defaults' }]}
        onChoose={() => state.setConfirming({ all: true })}
      />
    </>
  );
}

function historyContext(props: SkillsPageProps, skills: SkillsState): HistoryContext | undefined {
  const { versions, rollback } = props.api;
  if (!versions || !rollback) return undefined;
  return {
    api: { versions, rollback },
    onUnauthorized: props.onUnauthorized,
    onRestored: skills.retry,
  };
}

function reachContext(
  props: SkillsPageProps,
  skills: SkillsState,
  state: PageState,
): SkillReachContext | undefined {
  const { widen } = props.api;
  if (!widen) return undefined;
  return {
    api: { widen },
    onUnauthorized: props.onUnauthorized,
    onWidened: (name) => {
      state.setStatus(`${name} is now available to all agents.`);
      skills.retry();
    },
  };
}

function defaultsContext(skills: SkillsState, state: PageState): SkillDefaultContext | undefined {
  const { setDefault, clearDefault } = skills;
  if (!setDefault || !clearDefault) return undefined;
  return { setDefault, clearDefault, onStatus: state.setStatus };
}

function contexts(props: SkillsPageProps, skills: SkillsState, state: PageState) {
  return {
    history: historyContext(props, skills),
    reach: reachContext(props, skills, state),
    defaults: defaultsContext(skills, state),
  };
}

export function SkillsPage(props: SkillsPageProps) {
  const skills = useSkills(props.api, props.onUnauthorized);
  const noTool = useNoSkillsTool(props.agentTools, props.agents);
  const state = usePageState();
  return (
    <SettingsPage
      width="list"
      title="Skills"
      titleRef={state.title}
      description="Instructions agents load when a task needs them."
      learnMore={
        <>
          <p>{SKILLS_INTRO}</p>
          <p>{DEFAULT_HELP}</p>
        </>
      }
      actions={<PageActions state={state} />}
    >
      {noTool && <ToolNote onOpenTools={props.onOpenTools} />}
      <p className="system-status" role="status">
        {state.status}
      </p>
      <Lists skills={skills} state={state} {...contexts(props, skills, state)} />
      <Dialogs state={state} skills={skills} onUnauthorized={props.onUnauthorized} />
    </SettingsPage>
  );
}
