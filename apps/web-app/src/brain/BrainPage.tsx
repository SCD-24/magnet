import { useContext, useEffect, useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import { SettingsPage } from '../settings/SettingsPage';
import { SettingsTabs } from '../settings/SettingsTabs';
import type { BrainClient } from './brainApi';
import { Dialogs } from './BrainDialogs';
import { BrainExplorer } from './BrainExplorer';
import { Modes } from './BrainModes';
import { BrainStatsStrip } from './BrainStatsStrip';
import { Thresholds } from './BrainThresholds';
import { useBrain, usePageState, type BrainData, type Context } from './brainState';
import { FocusLessonContext } from './LessonCard';
import type { LessonFilter } from './lessonExplorer';
import { useBrainFocus } from './lessonFocus';

export const BRAIN_DESCRIPTION = 'What your agents learned from their own tasks.';
export const BRAIN_INTRO =
  'Browse by tool or program, filter by confidence or failure rate, pin or edit lessons, and choose per agent whether lessons are used.';
export const LESSON_GONE = 'That lesson is no longer available.';
export const LOAD_FAILED = 'Could not load the lessons.';

export interface BrainPageProps {
  api: BrainClient;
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

function useBrainTab(focusLessonId: string | null) {
  const [tab, setTab] = useState<BrainTab>('lessons');
  useEffect(() => {
    if (focusLessonId !== null) setTab('lessons');
  }, [focusLessonId]);
  return { tab, setTab };
}

function Content({ ctx, agents }: { ctx: Context; agents: Agent[] }) {
  const { phase, data, load } = ctx.brain;
  const focusLessonId = useContext(FocusLessonContext);
  const { tab, setTab } = useBrainTab(focusLessonId);
  const [filter, setFilter] = useState<LessonFilter>('all');
  if (phase === 'loading') return <p role="status">Loading the lessons…</p>;
  if (phase === 'error' || data === null) return <LoadError retry={() => void load()} />;
  const selectFromKpi = (next: LessonFilter): void => {
    setFilter(next);
    setTab('lessons');
  };
  const panels: Record<BrainTab, ReactNode> = {
    lessons: (
      <>
        <MissingLesson data={data} />
        <BrainExplorer data={data} ctx={ctx} filter={filter} onFilterChange={setFilter} />
      </>
    ),
    agents: <Modes data={data} agents={agents} ctx={ctx} />,
    advanced: <Thresholds data={data} ctx={ctx} />,
  };
  return (
    <>
      <BrainStatsStrip stats={data.stats} activeFilter={filter} onSelectFilter={selectFromKpi} />
      <div className="brain-tabs">
        <SettingsTabs
          tabs={TABS}
          active={tab}
          onSelect={setTab}
          panels={panels}
          orientation="horizontal"
        />
      </div>
    </>
  );
}

function Lines({ ctx }: { ctx: Context }) {
  return (
    <>
      <p className="system-status" role="status">
        {ctx.page.status}
      </p>
      <p className="field-error" role="alert">
        {ctx.page.failure}
      </p>
    </>
  );
}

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
        actions={
          <button
            type="button"
            className="button button-sm"
            onClick={() => ctx.page.setConfirming('startOver')}
          >
            Start over
          </button>
        }
      >
        <Lines ctx={ctx} />
        <Content ctx={ctx} agents={props.agents} />
        <Dialogs ctx={ctx} />
      </SettingsPage>
    </FocusLessonContext.Provider>
  );
}
