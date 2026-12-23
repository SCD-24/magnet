import type { BrainGroupKind, BrainLesson, BrainLessonGroupTotals } from '@magnet/api-contract';
import { useContext, useEffect, useMemo, useState } from 'react';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { BrainBulkBar } from './BrainBulkBar';
import { BrainGroupHeader } from './BrainGroupHeader';
import { BrainGroupSidebar } from './BrainGroupSidebar';
import { BrainPaginationBar, LessonSortSelect } from './BrainPaginationBar';
import type { BrainData, Context } from './brainState';
import { FocusLessonContext } from './LessonCard';
import { LessonRow } from './LessonRow';
import {
  DEFAULT_PAGE_SIZE,
  dedupeLessons,
  filterLessons,
  lessonFilterCounts,
  paginate,
  sortLessons,
  type LessonFilter,
  type LessonSort,
  type SelectedGroup,
} from './lessonExplorer';

const COUNT = new Intl.NumberFormat('en-US');

export interface BrainExplorerProps {
  data: BrainData;
  ctx: Context;
  filter: LessonFilter;
  onFilterChange: (next: LessonFilter) => void;
}

function buildFilterOptions(lessons: BrainLesson[]): FilterOption<LessonFilter>[] {
  const counts = lessonFilterCounts(lessons);
  const options: FilterOption<LessonFilter>[] = [{ id: 'all', label: 'All', count: counts.all }];
  const optional: ReadonlyArray<{ id: LessonFilter; label: string }> = [
    { id: 'strong', label: 'Strong' },
    { id: 'active', label: 'Active' },
    { id: 'candidate', label: 'Candidate' },
    { id: 'pinned', label: 'Pinned' },
    { id: 'failing', label: 'Failing' },
    { id: 'unused', label: 'Unused' },
    { id: 'paused', label: 'Paused' },
  ];
  for (const item of optional) {
    if (counts[item.id] > 0) options.push({ ...item, count: counts[item.id] });
  }
  return options;
}

function findGroupTotals(data: BrainData, selected: SelectedGroup): BrainLessonGroupTotals | null {
  if (selected === null) return null;
  const source = selected.kind === 'tool' ? data.tools.groups : data.programs.groups;
  return source.find((g) => g.group.name === selected.name) ?? null;
}

function scopedLessonsFor(
  data: BrainData,
  selected: SelectedGroup,
  allUnique: BrainLesson[],
): BrainLesson[] {
  if (selected === null) return allUnique;
  const list = selected.kind === 'tool' ? data.tools.lessons : data.programs.lessons;
  return list.filter((item) => item.group.name === selected.name);
}

function useSelection(validIds: Set<string>) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const cleaned = useMemo(() => {
    const next = new Set<string>();
    for (const id of selected) {
      if (validIds.has(id)) next.add(id);
    }
    return next;
  }, [selected, validIds]);
  const toggleOne = (id: string): void =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleMany = (ids: string[], allSelected: boolean): void =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  return {
    selected: cleaned,
    toggleOne,
    toggleMany,
    selectAll: (ids: string[]): void => setSelected(new Set(ids)),
    clear: (): void => setSelected(new Set()),
  };
}

function EmptyLessons({
  filtered,
  hasGroup,
  onClear,
}: {
  filtered: boolean;
  hasGroup: boolean;
  onClear: () => void;
}) {
  return (
    <div className="empty-state">
      <p className="settings-empty">
        {filtered
          ? 'No lessons match your current filter.'
          : hasGroup
            ? 'No lessons in this group.'
            : 'No lessons yet.'}
      </p>
      {filtered && (
        <button type="button" className="button button-sm" onClick={onClear}>
          Clear filters
        </button>
      )}
    </div>
  );
}

function useFocusPageSync(args: {
  focusLessonId: string | null;
  sorted: BrainLesson[];
  pageSize: number;
  selectedGroup: SelectedGroup;
  query: string;
  filter: LessonFilter;
  onResetFilters: () => void;
  onPage: (page: number) => void;
}): void {
  const { focusLessonId, sorted, pageSize, selectedGroup, query, filter, onResetFilters, onPage } =
    args;
  useEffect(() => {
    if (focusLessonId === null) return;
    if (selectedGroup !== null || query !== '' || filter !== 'all') {
      onResetFilters();
      return;
    }
    const index = sorted.findIndex((item) => item.id === focusLessonId);
    if (index >= 0) onPage(Math.floor(index / pageSize) + 1);
  }, [focusLessonId, sorted, pageSize, selectedGroup, query, filter, onResetFilters, onPage]);
}

function useExplorerState(
  data: BrainData,
  filter: LessonFilter,
  onFilterChange: (f: LessonFilter) => void,
) {
  const [kind, setKind] = useState<BrainGroupKind>('tool');
  const [selectedGroup, setSelectedGroup] = useState<SelectedGroup>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<LessonSort>('worked');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const focusLessonId = useContext(FocusLessonContext);

  const { lessons: allUnique, groupsByLesson } = useMemo(
    () => dedupeLessons(data.tools.lessons, data.programs.lessons),
    [data.tools.lessons, data.programs.lessons],
  );
  const activeGroupTotals = useMemo(
    () => findGroupTotals(data, selectedGroup),
    [data, selectedGroup],
  );
  const scoped = useMemo(
    () => scopedLessonsFor(data, activeGroupTotals ? selectedGroup : null, allUnique),
    [data, activeGroupTotals, selectedGroup, allUnique],
  );
  const filtered = useMemo(
    () => filterLessons(scoped, query, filter, groupsByLesson),
    [scoped, query, filter, groupsByLesson],
  );
  const sorted = useMemo(() => sortLessons(filtered, sort), [filtered, sort]);
  const paged = useMemo(() => paginate(sorted, page, pageSize), [sorted, page, pageSize]);
  const validIds = useMemo(() => new Set(allUnique.map((item) => item.id)), [allUnique]);
  const selection = useSelection(validIds);

  useFocusPageSync({
    focusLessonId,
    sorted,
    pageSize,
    selectedGroup,
    query,
    filter,
    onResetFilters: () => {
      setSelectedGroup(null);
      setQuery('');
      onFilterChange('all');
    },
    onPage: setPage,
  });

  const chooseGroup = (next: SelectedGroup): void => {
    setSelectedGroup(next);
    if (next !== null) setKind(next.kind);
    setPage(1);
  };
  return {
    ...{ kind, setKind, selectedGroup, chooseGroup, query, setQuery, sort, setSort },
    ...{ setPage, pageSize, setPageSize, allUnique, groupsByLesson, activeGroupTotals },
    ...{ scoped, sorted, paged, selection },
  };
}

type ExplorerState = ReturnType<typeof useExplorerState>;

function LessonListPane({ state, ctx }: { state: ExplorerState; ctx: Context }) {
  const { api, brain, page } = ctx;
  return (
    <ul className="brain-lesson-list" aria-label="Lessons">
      {state.paged.slice.map((lesson) => (
        <LessonRow
          key={lesson.id}
          lesson={lesson}
          groupsMeta={state.groupsByLesson.get(lesson.id)}
          selected={state.selection.selected.has(lesson.id)}
          onToggleSelect={state.selection.toggleOne}
          onSelectGroup={state.chooseGroup}
          onPin={(pinned) => brain.run(() => api.pinLesson(lesson.id, pinned))}
          onEdit={(text) =>
            brain.run(() =>
              api.editLesson(lesson.id, { user_text: text, expected_version: lesson.version }),
            )
          }
          onDelete={() => page.setConfirming({ lesson })}
          onReload={() => void brain.load(true)}
        />
      ))}
    </ul>
  );
}

function ExplorerFilterBar({
  state,
  filter,
  onFilterChange,
  isFiltered,
}: {
  state: ExplorerState;
  filter: LessonFilter;
  onFilterChange: (next: LessonFilter) => void;
  isFiltered: boolean;
}) {
  if (state.scoped.length === 0) return null;
  return (
    <SettingsFilterBar
      searchLabel="Search lessons"
      searchPlaceholder="Search lesson text, tool, or program…"
      query={state.query}
      onQueryChange={(next) => {
        state.setQuery(next);
        state.setPage(1);
      }}
      filters={buildFilterOptions(state.scoped)}
      activeFilter={filter}
      onFilterChange={(next) => {
        onFilterChange(next);
        state.setPage(1);
      }}
      filterGroupLabel="Filter lessons"
      extra={
        <LessonSortSelect
          value={state.sort}
          onChange={(next) => {
            state.setSort(next);
            state.setPage(1);
          }}
        />
      }
      summary={
        isFiltered
          ? `Showing ${COUNT.format(state.sorted.length)} of ${COUNT.format(state.scoped.length)} lessons`
          : undefined
      }
    />
  );
}

function ExplorerMain({
  state,
  ctx,
  filter,
  onFilterChange,
}: {
  state: ExplorerState;
  ctx: Context;
  filter: LessonFilter;
  onFilterChange: (next: LessonFilter) => void;
}) {
  const isFiltered = state.query.trim() !== '' || filter !== 'all';
  const pageIds = state.paged.slice.map((item) => item.id);
  const allPageSelected =
    pageIds.length > 0 && pageIds.every((id) => state.selection.selected.has(id));
  const clearFilters = (): void => {
    state.setQuery('');
    onFilterChange('all');
  };
  const askBulkDelete = (): void =>
    ctx.page.setConfirming({
      bulkDelete: [...state.selection.selected],
      onCleared: state.selection.clear,
    });
  return (
    <div className="brain-explorer-main">
      <BrainGroupHeader
        totals={state.activeGroupTotals}
        totalCount={state.allUnique.length}
        ctx={ctx}
      />
      <ExplorerFilterBar {...{ state, filter, onFilterChange, isFiltered }} />
      <BrainBulkBar
        selectedCount={state.selection.selected.size}
        pageCount={state.paged.slice.length}
        totalMatching={state.sorted.length}
        allPageSelected={allPageSelected}
        onTogglePage={() => state.selection.toggleMany(pageIds, allPageSelected)}
        onSelectAllMatching={() => state.selection.selectAll(state.sorted.map((item) => item.id))}
        onClear={state.selection.clear}
        onDeleteSelected={askBulkDelete}
      />
      {state.paged.slice.length === 0 ? (
        <EmptyLessons
          filtered={isFiltered}
          hasGroup={state.activeGroupTotals !== null}
          onClear={clearFilters}
        />
      ) : (
        <LessonListPane state={state} ctx={ctx} />
      )}
      <BrainPaginationBar
        {...state.paged}
        total={state.sorted.length}
        pageSize={state.pageSize}
        onPage={state.setPage}
        onPageSize={(size) => {
          state.setPageSize(size);
          state.setPage(1);
        }}
      />
    </div>
  );
}

export function BrainExplorer({ data, ctx, filter, onFilterChange }: BrainExplorerProps) {
  const state = useExplorerState(data, filter, onFilterChange);
  return (
    <div className="brain-explorer">
      <BrainGroupSidebar
        kind={state.kind}
        onKindChange={state.setKind}
        toolGroups={data.tools.groups}
        programGroups={data.programs.groups}
        totalLessons={state.allUnique.length}
        selected={state.activeGroupTotals ? state.selectedGroup : null}
        onSelect={state.chooseGroup}
      />
      <ExplorerMain state={state} ctx={ctx} filter={filter} onFilterChange={onFilterChange} />
    </div>
  );
}
