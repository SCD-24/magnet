/** Props of Skeleton. */
export interface SkeletonProps {
  className?: string;
}

/** Props of SkeletonRows. */
export interface SkeletonRowsProps {
  count: number;
  /** Announced once to screen readers, e.g. 'Loading messages…'. */
  label: string;
  className?: string;
}

/**
 * Decorative placeholder block shown while content loads.
 * @param props - optional extra class name.
 * @returns the hidden block.
 */
export function Skeleton({ className }: SkeletonProps) {
  return <span className={className ? `skeleton ${className}` : 'skeleton'} aria-hidden="true" />;
}

/**
 * A busy region of skeleton rows announced once via `label`.
 * @param props - row count, accessible label and optional class name.
 * @returns the status region.
 */
export function SkeletonRows({ count, label, className }: SkeletonRowsProps) {
  return (
    <div
      className={className ? `skeleton-rows ${className}` : 'skeleton-rows'}
      role="status"
      aria-busy="true"
    >
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: count }, (_, index) => (
        <Skeleton key={index} className="skeleton-row" />
      ))}
    </div>
  );
}
