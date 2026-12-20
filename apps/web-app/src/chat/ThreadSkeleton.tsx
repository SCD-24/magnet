import { Skeleton } from '../states/Skeleton';

const WIDTHS = ['wide', 'narrow', 'wide', 'narrow'] as const;

export function ThreadSkeleton() {
  return (
    <div className="skeleton-rows thread-skeleton" role="status" aria-busy="true">
      <span className="visually-hidden">Loading messages…</span>
      {WIDTHS.map((width, index) => (
        <Skeleton key={index} className={`skeleton-row skeleton-row-${width}`} />
      ))}
    </div>
  );
}
