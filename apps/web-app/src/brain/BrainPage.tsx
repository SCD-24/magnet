import { useContext, useEffect, useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import type { BrainClient } from './brainApi';
import { SettingsPage } from '../settings/SettingsPage';
import { SettingsTabs } from '../settings/SettingsTabs';
import { Dialogs } from './BrainDialogs';
import { Groups } from './BrainGroups';
import { Modes, StatsStrip } from './BrainModes';
import { Thresholds } from './BrainThresholds';
import { useBrain, usePageState, type BrainData, type Context } from './brainState';
import { FocusLessonContext } from './LessonCard';
import { useBrainFocus } from './lessonFocus';

/** The line under the page title. */
export const BRAIN_DESCRIPTION = 'What your agents learned from their own tasks.';
/** The longer help under the page description, shown under Learn more. */
export const BRAIN_INTRO =
  'Review, pin, edit or delete a lesson, pause a tool or program, and choose per agent whether lessons are used.';
/** Shown when the lesson the user came for is not in the loaded lists. */
export const LESSON_GONE = 'That lesson is no longer available.';
/** Shown when the lessons cannot be loaded. */
export const LOAD_FAILED = 'Could not load the lessons.';

/** Props of BrainPage. */
export interface BrainPageProps {
  api: BrainClient;
  /** The user's active agents, each with its own brain mode. */
  agents: Agent[];
  onUnauthorized: () => void;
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

/** A plain line when the lesson named in the address is not in the loaded lists. */
function MissingLesson({ data }: { data: BrainData }) {
  const id = useContext(FocusLessonContext);
  const listed = [...data.tools.lessons, ...data.programs.lessons].some((l) => l.id === id);
  return id === null || listed ? null : <p className="system-description">{LESSON_GONE}</p>;
}

type BrainTab = 'lessons' | 'agents' | 'advanced';

const TABS: ReadonlyArray<{ id: BrainTab; label: string }> = [
  { id: 'lessons', label: 'Lessons' },
  { id: 'agents', label: 'Agents' },
  { id: 'advanced', label: 'Advanced' },
];

/** The selected tab; a lesson named in the address selects Lessons. */
function useBrainTab(focusLessonId: string | null) {
  const [tab, setTab] = useState<BrainTab>('lessons');
  useEffect(() => {
    if (focusLessonId !== null) setTab('lessons');
  }, [focusLessonId]);
  return { tab, setTab };
}

function Panels({ data, ctx, agents }: { data: BrainData; ctx: Context; agents: Agent[] }) {
  const { tab, setTab } = useBrainTab(useContext(FocusLessonContext));
  const panels: Record<BrainTab, ReactNode> = {
    lessons: (
      <>
        <MissingLesson data={data} />
        <Groups heading="Tools" kind="tool" list={data.tools} ctx={ctx} />
        <Groups heading="Programs" kind="program" list={data.programs} ctx={ctx} />
      </>
    ),
    agents: <Modes data={data} agents={agents} ctx={ctx} />,
    advanced: <Thresholds data={data} ctx={ctx} />,
  };
  return (
    <div className="brain-tabs">
      <SettingsTabs
        tabs={TABS}
        active={tab}
        onSelect={setTab}
        panels={panels}
        orientation="horizontal"
      />
    </div>
  );
}

function Content({ ctx, agents }: { ctx: Context; agents: Agent[] }) {
  const { phase, data, load } = ctx.brain;
  if (phase === 'loading') return <p role="status">Loading the lessons…</p>;
  if (phase === 'error' || data === null) return <LoadError retry={() => void load()} />;
  return (
    <>
      <StatsStrip stats={data.stats} />
      <Panels data={data} ctx={ctx} agents={agents} />
    </>
  );
}

function Lines({ ctx }: { ctx: Context }) {
  return (
    <>
      <div className="app-actions">
        <button
          type="button"
          className="button"
          onClick={() => ctx.page.setConfirming('startOver')}
        >
          Start over
        </button>
      </div>
      <p className="system-status" role="status">
        {ctx.page.status}
      </p>
      <p className="field-error" role="alert">
        {ctx.page.failure}
      </p>
    </>
  );
}

/**
 * Full-page Lessons view: what the brain learned, grouped by tool then program, with pin, edit and
 * delete per lesson, pause and delete per group, the brain mode per agent, and Start over.
 * @param props - the client, the agents, the expiry callback and the back handler.
 * @returns the page.
 */
export function BrainPage(props: BrainPageProps) {
  const brain = useBrain(props.api, props.agents, props.onUnauthorized);
  const page = usePageState();
  const focusLessonId = useBrainFocus();
  const ctx: Context = { api: props.api, brain, page, onUnauthorized: props.onUnauthorized };
  return (
    <FocusLessonContext.Provider value={focusLessonId}>
      <SettingsPage
        width="list"
        title="Lessons"
        titleRef={page.title}
        description={BRAIN_DESCRIPTION}
        learnMore={<p>{BRAIN_INTRO}</p>}
      >
        <Lines ctx={ctx} />
        <Content ctx={ctx} agents={props.agents} />
        <Dialogs ctx={ctx} />
      </SettingsPage>
    </FocusLessonContext.Provider>
  );
}
