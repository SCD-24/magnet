import type { ReactNode } from 'react';
import { Skeleton } from '../states/Skeleton';
import { RailBrand } from './Wordmark';

/** Props of RailSkeleton. */
export interface RailSkeletonProps {
  /** Pinned to the bottom of the rail. */
  footer?: ReactNode;
}

const ROWS = ['a', 'b', 'c', 'd'];

/**
 * Placeholder agent rail with the same landmark and outer element as AgentRail.
 * @param props - optional footer.
 * @returns the busy rail.
 */
export function RailSkeleton({ footer }: RailSkeletonProps) {
  return (
    <nav className="rail" aria-label="Agents" aria-busy="true">
      <RailBrand />
      <span className="visually-hidden" role="status">
        Loading agents…
      </span>
      <ul className="rail-list" aria-hidden="true">
        {ROWS.map((row) => (
          <li key={row}>
            <span className="rail-item rail-item-skeleton">
              <Skeleton className="skeleton-avatar" />
              <Skeleton className="skeleton-line" />
            </span>
          </li>
        ))}
      </ul>
      {footer && <div className="rail-footer">{footer}</div>}
    </nav>
  );
}
