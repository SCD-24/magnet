import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { BrainLesson, BrainLessonList } from '@magnet/api-contract';
import type { Agent } from '../api';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { SettingsPage } from '../settings/SettingsPage';
import { SettingsTabs } from '../settings/SettingsTabs';
import type { BrainClient } from './brainApi';
import { Dialogs } from './BrainDialogs';
import { Groups } from './BrainGroups';
import { Modes, StatsStrip } from './BrainModes';
import { Thresholds } from './BrainThresholds';
import { useBrain, usePageState, type BrainData, type Context } from './brainState';
import { FocusLessonContext } from './LessonCard';
import { useBrainFocus } from './lessonFocus';

export const BRAIN_DESCRIPTION = 'What your agents learned from their own tasks.';
export const BRAIN_INTRO =
  'Review, pin, edit or delete a lesson, pause a tool or program, and choose per agent whether lessons are used.';
export const LESSON_GONE = 'That lesson is no longer available.';
export const LOAD_FAILED = 'Could not load the lessons.';

export interface BrainPageProps {
  api: BrainClient;
  agents: Agent[];
  onUnauthorized: () => void;
}

type LessonFilter = 'all' | 'candidate' | 'active' | 'strong' | 'pinned' | 'paused';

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

function lessonMatches(lesson: BrainLesson, query: string, filter: LessonFilter): boolean {
  if (filter === 'pinned' && !lesson.pinned) return false;
  if (filter === 'paused' && !lesson.paused) return false;
  if (
    (filter === 'candidate' || filter === 'active' || filter === 'strong') &&
    lesson.state !== filter
  ) {
    return false;
  }
  if (!query) return true;
  const hay = `${lesson.template} ${lesson.group.name} ${lesson.state}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

function filterList(list: BrainLessonList, query: string, filter: LessonFilter): BrainLessonList {
  if (!query && filter === 'all') return list;
  const lessons = list.lessons.filter((lesson) => lessonMatches(lesson, query, filter));
  const groups = list.groups.filter((totals) => {
    const hasMatch = lessons.some(
      (l) => l.group.kind === totals.group.kind && l.group.name === totals.group.name,
    );
    if (hasMatch) return true;
    if (filter === 'paused' && totals.paused) return true;
    return filter === 'all' && query !== '' && totals.group.name.toLowerCase().includes(query);
  });
  return { groups, lessons };
}

function lessonFilterOptions(all: BrainLesson[]): FilterOption<LessonFilter>[] {
  const opts: FilterOption<LessonFilter>[] = [{ id: 'all', label: 'All', count: all.length }];
  const states: Array<{ id: LessonFilter; label: string; match: (l: BrainLesson) => boolean }> = [
    { id: 'strong', label: 'Strong', match: (l) => l.state === 'strong' },
    { id: 'active', label: 'Active', match: (l) => l.state === 'active' },
    { id: 'candidate', label: 'Candidate', match: (l) => l.state === 'candidate' },
    { id: 'pinned', label: 'Pinned', match: (l) => l.pinned },
    { id: 'paused', label: 'Paused', match: (l) => l.paused },
  ];
  for (const s of states) {
    const count = all.filter(s.match).length;
    if (count > 0) opts.push({ id: s.id, label: s.label, count });
  }
  return opts;
}

function LessonsTabPanel({ data, ctx }: { data: BrainData; ctx: Context }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LessonFilter>('all');
  const trimmed = query.trim().toLowerCase();
  const allLessons = useMemo(
    () => [...data.tools.lessons, ...data.programs.lessons],
    [data.tools.lessons, data.programs.lessons],
  );
  const tools = useMemo(
    () => filterList(data.tools, trimmed, filter),
    [data.tools, trimmed, filter],
  );
  const programs = useMemo(
    () => filterList(data.programs, trimmed, filter),
    [data.programs, trimmed, filter],
  );
  const filtered = trimmed !== '' || filter !== 'all';
  const shownCount = tools.lessons.length + programs.lessons.length;
  return (
    <>
      <MissingLesson data={data} />
      {allLessons.length > 0 && (
        <SettingsFilterBar
          searchLabel="Search lessons"
          searchPlaceholder="Search by lesson text or tool/program name…"
          query={query}
          onQueryChange={setQuery}
          filters={lessonFilterOptions(allLessons)}
          activeFilter={filter}
          onFilterChange={setFilter}
          filterGroupLabel="Filter lessons"
          summary={filtered ? `Showing ${shownCount} of ${allLessons.length} lessons` : undefined}
        />
      )}
      <Groups heading="Tools" kind="tool" list={tools} ctx={ctx} />
      <Groups heading="Programs" kind="program" list={programs} ctx={ctx} />
    </>
  );
}

function Panels({ data, ctx, agents }: { data: BrainData; ctx: Context; agents: Agent[] }) {
  const { tab, setTab } = useBrainTab(useContext(FocusLessonContext));
  const panels: Record<BrainTab, ReactNode> = {
    lessons: <LessonsTabPanel data={data} ctx={ctx} />,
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
