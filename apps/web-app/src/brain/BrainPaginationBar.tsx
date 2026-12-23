import type { LessonSort } from './lessonExplorer';

const PAGE_SIZE_SMALL = 25;
const PAGE_SIZE_MEDIUM = 50;
const PAGE_SIZE_LARGE = 100;
const PAGE_SIZES = [PAGE_SIZE_SMALL, PAGE_SIZE_MEDIUM, PAGE_SIZE_LARGE] as const;
const COUNT = new Intl.NumberFormat('en-US');

const SORT_OPTIONS: ReadonlyArray<{ id: LessonSort; label: string }> = [
  { id: 'worked', label: 'Most worked' },
  { id: 'failed', label: 'Most failures' },
  { id: 'fail_rate', label: 'Highest failure rate' },
  { id: 'recent', label: 'Recently used' },
  { id: 'tasks', label: 'Most tasks seen' },
  { id: 'newest', label: 'Newest' },
];

export function LessonSortSelect({
  value,
  onChange,
}: {
  value: LessonSort;
  onChange: (next: LessonSort) => void;
}) {
  return (
    <label className="agent-sort-label">
      <span className="visually-hidden">Sort lessons</span>
      <select
        className="input agent-sort-select"
        aria-label="Sort lessons"
        value={value}
        onChange={(event) => onChange(event.target.value as LessonSort)}
      >
        {SORT_OPTIONS.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export interface BrainPaginationBarProps {
  safePage: number;
  totalPages: number;
  start: number;
  end: number;
  total: number;
  pageSize: number;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}

export function BrainPaginationBar(props: BrainPaginationBarProps) {
  const { safePage, totalPages, start, end, total, pageSize, onPage, onPageSize } = props;
  if (total === 0) return null;
  return (
    <nav className="brain-pagination" aria-label="Lesson pages">
      <span className="brain-pagination-range">
        {`Showing ${COUNT.format(start)}–${COUNT.format(end)} of ${COUNT.format(total)}`}
      </span>
      <div className="brain-pagination-controls">
        <label className="brain-pagesize-label">
          <span className="visually-hidden">Lessons per page</span>
          <select
            className="input agent-sort-select"
            aria-label="Lessons per page"
            value={pageSize}
            onChange={(event) => onPageSize(Number(event.target.value))}
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {`${size} / page`}
              </option>
            ))}
          </select>
        </label>
        {totalPages > 1 && (
          <>
            <button
              type="button"
              className="button button-sm"
              disabled={safePage <= 1}
              onClick={() => onPage(safePage - 1)}
            >
              Previous
            </button>
            <span className="brain-pagination-page">
              {`Page ${COUNT.format(safePage)} of ${COUNT.format(totalPages)}`}
            </span>
            <button
              type="button"
              className="button button-sm"
              disabled={safePage >= totalPages}
              onClick={() => onPage(safePage + 1)}
            >
              Next
            </button>
          </>
        )}
      </div>
    </nav>
  );
}
