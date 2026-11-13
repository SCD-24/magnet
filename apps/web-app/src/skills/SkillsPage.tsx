import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { ConfirmDialog, type ConfirmDialogProps } from '../agentsPage/ConfirmDialog';
import type { Agent, Api } from '../api';
import { TOOLS_PATH } from '../tools/useToolsRoute';
import { SkillCard } from './SkillCard';
import { SkillEditor } from './SkillEditor';
import { SkillHistory } from './SkillHistory';
import type { SkillReachContext } from './SkillReach';
import type { SkillHistoryApi, SkillItem, SkillReachApi, SkillsApi } from './skillsApi';
import { LOAD_FAILED, useNoSkillsTool, useSkills, type SkillsState } from './useSkills';

/** The line under the page title. */
export const SKILLS_INTRO =
  'Instructions your agents can load when a task needs them. A skill reaches all your agents unless it is limited to one; switch a skill off for one agent in that agent settings.';
/** Confirmation text of Reset defaults. */
export const RESET_DEFAULTS_TEXT =
  'Restore the built-in skills to their defaults? Your own skills are not changed.';

/** Props of SkillsPage. */
export interface SkillsPageProps {
  /**
   * The skills client; with the history calls too, each skill gets a History button, and with
   * the widen call each scoped skill gets a reach button.
   */
  api: SkillsApi & Partial<SkillHistoryApi & SkillReachApi>;
  /** Reads each agent's tools, to tell whether any agent can load skills at all. */
  agentTools: Pick<Api, 'getAgentTools'>;
  /** The user's active agents. */
  agents: Agent[];
  onUnauthorized: () => void;
  /** Opens the Tools page; without it the note has no link. */
  onOpenTools?: () => void;
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
}

/** The open editor: a skill to edit, or `{}` to add one. */
type Editing = { skill?: SkillItem } | null;
/** The open confirmation: reset or delete of one skill, or Reset defaults. */
type Confirming = { skill: SkillItem } | { all: true } | null;

/** Dialog state, the status line, and a focus request for the title after a dialog's action. */
function usePageState() {
  const [editing, setEditing] = useState<Editing>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [status, setStatus] = useState('');
  const [historyKey, setHistoryKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Runs after a closed dialog has restored focus, so the title wins.
    if (focusRequest > 0) title.current?.focus();
  }, [focusRequest]);
  const done = (text: string): void => {
    setStatus(text);
    setConfirming(null);
    setFocusRequest((count) => count + 1);
  };
  return {
    ...{ editing, setEditing, confirming, setConfirming, status, setStatus, title, done },
    historyKey,
    setHistoryKey,
  };
}

type PageState = ReturnType<typeof usePageState>;
type ConfirmTexts = Pick<
  ConfirmDialogProps,
  'title' | 'message' | 'confirmLabel' | 'confirm' | 'onDone' | 'failedText'
>;
type Done = (text: string) => void;

/** Texts and action of the Reset defaults confirmation. */
function resetAllProps(skills: SkillsState, done: Done): ConfirmTexts {
  return {
    title: 'Reset defaults',
    message: RESET_DEFAULTS_TEXT,
    confirmLabel: 'Reset defaults',
    confirm: skills.resetDefaults,
    onDone: () => done('The built-in skills were restored to their defaults.'),
    failedText: 'Could not reset the skills. Try again.',
  };
}

/** Texts and action of resetting one built-in skill, or deleting one of the user's own. */
function removeOneProps(skill: SkillItem, skills: SkillsState, done: Done): ConfirmTexts {
  const { builtin, name } = skill;
  const confirm = (): Promise<void> => skills.remove(skill.key);
  if (!builtin) {
    return {
      confirm,
      title: 'Delete skill',
      message: `Delete ${name}? Your agents stop seeing it. This cannot be undone.`,
      confirmLabel: 'Delete',
      onDone: () => done(`${name} was deleted.`),
      failedText: 'Could not delete the skill. Try again.',
    };
  }
  return {
    confirm,
    title: 'Reset to default',
    message: `Reset ${name} to its default texts?`,
    confirmLabel: 'Reset to default',
    onDone: () => done(`${name} was reset to its default.`),
    failedText: 'Could not reset the skill. Try again.',
  };
}

interface DialogsProps {
  state: PageState;
  skills: SkillsState;
  onUnauthorized: () => void;
}

/** The editor of the open skill, or of a new one. */
function EditorSlot({ state, skills, onUnauthorized }: DialogsProps) {
  const { editing } = state;
  if (!editing) return null;
  const key = editing.skill?.key ?? null;
  const saved = (texts: { name: string }): void => {
    state.setEditing(null);
    state.setStatus(`${texts.name} was saved.`);
  };
  return (
    <SkillEditor
      skill={editing.skill}
      save={(texts) => skills.save(key, texts)}
      onUnauthorized={onUnauthorized}
      onClose={() => state.setEditing(null)}
      onSaved={saved}
    />
  );
}

function Dialogs(props: DialogsProps) {
  const { state, skills, onUnauthorized } = props;
  if (state.editing) return <EditorSlot {...props} />;
  if (!state.confirming) return null;
  const { confirming, done } = state;
  const texts =
    'all' in confirming
      ? resetAllProps(skills, done)
      : removeOneProps(confirming.skill, skills, done);
  return (
    <ConfirmDialog
      {...texts}
      onUnauthorized={onUnauthorized}
      onClose={() => state.setConfirming(null)}
    />
  );
}

/** Title row; the title takes focus when the page opens. */
function Header({
  onBack,
  title,
}: {
  onBack?: () => void;
  title: RefObject<HTMLHeadingElement | null>;
}) {
  useEffect(() => title.current?.focus(), [title]);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Skills
      </h1>
    </header>
  );
}

/** Note that no agent can load skills yet, linking to the Tools page when it can be opened. */
function ToolNote({ onOpenTools }: { onOpenTools?: () => void }) {
  const open = (event: MouseEvent): void => {
    event.preventDefault();
    onOpenTools?.();
  };
  return (
    <p className="system-intro">
      None of your agents has the Skills tool, so they cannot load skills yet.{' '}
      {onOpenTools && (
        <a href={TOOLS_PATH} onClick={open}>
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

/** What a skill's inline history needs from the page. */
interface HistoryContext {
  api: SkillHistoryApi;
  onUnauthorized: () => void;
  /** Reloads the skills after a version was restored. */
  onRestored: () => void;
}

interface GroupProps {
  heading: string;
  items: SkillItem[];
  empty: string;
  state: PageState;
  history?: HistoryContext;
  reach?: SkillReachContext;
}

/** The History button handler and the open history of one card, when the client supports it. */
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

/** One titled list of skill cards. */
function Group({ heading, items, empty, state, history, reach }: GroupProps) {
  const id = `skills-${heading.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <section className="agents-page-section" aria-labelledby={id}>
      <h2 id={id} className="agents-page-heading">
        {heading}
      </h2>
      {items.length === 0 && <p className="system-description">{empty}</p>}
      <ul className="agents-page-list">
        {items.map((skill) => (
          <SkillCard
            key={skill.key}
            skill={skill}
            onEdit={() => state.setEditing({ skill })}
            onRemove={() => state.setConfirming({ skill })}
            reach={reach}
            {...historyProps(skill, state, history)}
          />
        ))}
      </ul>
    </section>
  );
}

interface ListsProps {
  skills: SkillsState;
  state: PageState;
  history?: HistoryContext;
  reach?: SkillReachContext;
}

function Lists({ skills, state, history, reach }: ListsProps) {
  if (skills.phase === 'loading') return <p role="status">Loading the skills…</p>;
  if (skills.phase === 'error') return <LoadError retry={skills.retry} />;
  const builtin = skills.skills.filter((skill) => skill.builtin);
  const own = skills.skills.filter((skill) => !skill.builtin);
  const common = { state, history, reach };
  return (
    <>
      <Group heading="Built-in skills" items={builtin} empty="" {...common} />
      <Group
        heading="Your skills"
        items={own}
        empty="You have no skills of your own yet."
        {...common}
      />
    </>
  );
}

function Toolbar({ state }: { state: PageState }) {
  return (
    <div className="app-actions">
      <button type="button" className="button" onClick={() => state.setEditing({})}>
        Add skill
      </button>
      <button type="button" className="button" onClick={() => state.setConfirming({ all: true })}>
        Reset defaults
      </button>
    </div>
  );
}

/** The history wiring, or undefined when the client has no history calls. */
function historyContext(props: SkillsPageProps, skills: SkillsState): HistoryContext | undefined {
  const { versions, rollback } = props.api;
  if (!versions || !rollback) return undefined;
  return {
    api: { versions, rollback },
    onUnauthorized: props.onUnauthorized,
    onRestored: skills.retry,
  };
}

/** The widen wiring, or undefined when the client has no widen call. */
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

/**
 * Full-page Skills view: the built-in skills (edit, reset) and the user's own (edit, delete), with
 * Add skill and Reset defaults, and a note when no agent has the Skills tool.
 * @param props - the clients, the agents, the expiry callback and the navigation handlers.
 * @returns the page.
 */
export function SkillsPage(props: SkillsPageProps) {
  const skills = useSkills(props.api, props.onUnauthorized);
  const noTool = useNoSkillsTool(props.agentTools, props.agents);
  const state = usePageState();
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={props.onBack} title={state.title} />
        <p className="system-intro">{SKILLS_INTRO}</p>
        {noTool && <ToolNote onOpenTools={props.onOpenTools} />}
        <Toolbar state={state} />
        <p className="system-status" role="status">
          {state.status}
        </p>
        <Lists
          skills={skills}
          state={state}
          history={historyContext(props, skills)}
          reach={reachContext(props, skills, state)}
        />
        <Dialogs state={state} skills={skills} onUnauthorized={props.onUnauthorized} />
      </div>
    </div>
  );
}
