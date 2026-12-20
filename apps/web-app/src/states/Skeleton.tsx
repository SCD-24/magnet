export interface SkeletonProps {
  className?: string;
}

export interface SkeletonRowsProps {
  count: number;
  label: string;
  className?: string;
}

export function Skeleton({ className }: SkeletonProps) {
  return <span className={className ? `skeleton ${className}` : 'skeleton'} aria-hidden="true" />;
}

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
