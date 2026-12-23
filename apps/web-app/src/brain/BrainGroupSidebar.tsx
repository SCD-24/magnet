import type { BrainGroupKind, BrainLessonGroupTotals } from '@magnet/api-contract';
import { useMemo, useState } from 'react';
import {
  GROUP_SIDEBAR_BATCH,
  filterAndSortGroups,
  successRate,
  type GroupSort,
  type SelectedGroup,
} from './lessonExplorer';

const COUNT = new Intl.NumberFormat('en-US');
const HEALTH_LOW_THRESHOLD = 60;
const HEALTH_MED_THRESHOLD = 85;

export interface BrainGroupSidebarProps {
  kind: BrainGroupKind;
  onKindChange: (kind: BrainGroupKind) => void;
  toolGroups: BrainLessonGroupTotals[];
  programGroups: BrainLessonGroupTotals[];
  totalLessons: number;
  selected: SelectedGroup;
  onSelect: (group: SelectedGroup) => void;
}

function HealthBar({ worked, failed }: { worked: number; failed: number }) {
  const rate = successRate(worked, failed);
  if (rate === null) return null;
  const tone = rate < HEALTH_LOW_THRESHOLD ? 'low' : rate < HEALTH_MED_THRESHOLD ? 'mid' : 'high';
  return (
    <span className="brain-health-bar" aria-hidden="true">
      <span className="brain-health-bar-fill" data-tone={tone} style={{ width: `${rate}%` }} />
    </span>
  );
}

function GroupItem({
  totals,
  active,
  onSelect,
}: {
  totals: BrainLessonGroupTotals;
  active: boolean;
  onSelect: () => void;
}) {
  const { group, lesson_count: count, worked, failed, paused } = totals;
  const rate = successRate(worked, failed);
  const title =
    rate === null
      ? `${group.name}: ${count} lessons`
      : `${group.name}: ${count} lessons, ${worked} worked, ${failed} failed (${rate}%)`;
  return (
    <li>
      <button
        type="button"
        className="brain-group-item"
        aria-current={active ? 'true' : undefined}
        title={title}
        onClick={onSelect}
      >
        <span className="brain-group-item-top">
          <span className="brain-group-item-name">{group.name}</span>
          {paused && <span className="brain-pill brain-pill-muted">Paused</span>}
          <span className="brain-group-item-count">{COUNT.format(count)}</span>
        </span>
        <HealthBar worked={worked} failed={failed} />
      </button>
    </li>
  );
}

function KindToggle({
  kind,
  toolCount,
  programCount,
  onKindChange,
}: {
  kind: BrainGroupKind;
  toolCount: number;
  programCount: number;
  onKindChange: (kind: BrainGroupKind) => void;
}) {
  return (
    <div className="brain-kind-toggle" role="group" aria-label="Group lessons by">
      <button
        type="button"
        className="button button-sm skill-filter"
        aria-pressed={kind === 'tool'}
        onClick={() => onKindChange('tool')}
      >
        Tools<span className="settings-filter-count">{COUNT.format(toolCount)}</span>
      </button>
      <button
        type="button"
        className="button button-sm skill-filter"
        aria-pressed={kind === 'program'}
        onClick={() => onKindChange('program')}
      >
        Programs<span className="settings-filter-count">{COUNT.format(programCount)}</span>
      </button>
    </div>
  );
}

function GroupControls({
  kind,
  query,
  sort,
  onQuery,
  onSort,
}: {
  kind: BrainGroupKind;
  query: string;
  sort: GroupSort;
  onQuery: (next: string) => void;
  onSort: (next: GroupSort) => void;
}) {
  return (
    <div className="brain-group-controls">
      <input
        type="search"
        className="settings-filter-input"
        aria-label={`Filter ${kind === 'tool' ? 'tools' : 'programs'}`}
        placeholder={`Filter ${kind === 'tool' ? 'tools' : 'programs'}…`}
        value={query}
        onChange={(event) => onQuery(event.target.value)}
      />
      <select
        className="input agent-sort-select"
        aria-label="Sort groups"
        value={sort}
        onChange={(event) => onSort(event.target.value as GroupSort)}
      >
        <option value="count">Most lessons</option>
        <option value="failed">Most failures</option>
        <option value="fail_rate">Lowest success</option>
        <option value="name">Name (A–Z)</option>
      </select>
    </div>
  );
}

function GroupList({
  visible,
  rawCount,
  selected,
  onSelect,
}: {
  visible: BrainLessonGroupTotals[];
  rawCount: number;
  selected: SelectedGroup;
  onSelect: (group: SelectedGroup) => void;
}) {
  if (visible.length === 0) {
    return (
      <p className="settings-empty">{rawCount === 0 ? 'No groups yet.' : 'No matching groups.'}</p>
    );
  }
  return (
    <ul className="brain-group-list">
      {visible.map((totals) => (
        <GroupItem
          key={`${totals.group.kind}:${totals.group.name}`}
          totals={totals}
          active={
            selected !== null &&
            selected.kind === totals.group.kind &&
            selected.name === totals.group.name
          }
          onSelect={() => onSelect(totals.group)}
        />
      ))}
    </ul>
  );
}

export function BrainGroupSidebar(props: BrainGroupSidebarProps) {
  const { kind, onKindChange, toolGroups, programGroups, totalLessons, selected, onSelect } = props;
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<GroupSort>('count');
  const [limit, setLimit] = useState(GROUP_SIDEBAR_BATCH);
  const rawGroups = kind === 'tool' ? toolGroups : programGroups;
  const groups = useMemo(
    () => filterAndSortGroups(rawGroups, query, sort),
    [rawGroups, query, sort],
  );
  const visible = groups.slice(0, limit);
  const more = groups.length - visible.length;
  return (
    <aside className="brain-sidebar" aria-label="Lesson groups">
      <button
        type="button"
        className="brain-group-item brain-group-all"
        aria-current={selected === null ? 'true' : undefined}
        onClick={() => onSelect(null)}
      >
        <span className="brain-group-item-top">
          <span className="brain-group-item-name">All lessons</span>
          <span className="brain-group-item-count">{COUNT.format(totalLessons)}</span>
        </span>
      </button>
      <KindToggle
        kind={kind}
        toolCount={toolGroups.length}
        programCount={programGroups.length}
        onKindChange={(next) => {
          onKindChange(next);
          setQuery('');
          setLimit(GROUP_SIDEBAR_BATCH);
        }}
      />
      {rawGroups.length > 1 && (
        <GroupControls kind={kind} query={query} sort={sort} onQuery={setQuery} onSort={setSort} />
      )}
      <GroupList
        visible={visible}
        rawCount={rawGroups.length}
        selected={selected}
        onSelect={onSelect}
      />
      {more > 0 && (
        <button
          type="button"
          className="button button-sm"
          onClick={() => setLimit((n) => n + GROUP_SIDEBAR_BATCH)}
        >
          {`Show ${Math.min(more, GROUP_SIDEBAR_BATCH)} more (${more} left)`}
        </button>
      )}
    </aside>
  );
}
