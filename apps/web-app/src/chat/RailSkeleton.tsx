import type { ReactNode } from 'react';
import { Skeleton } from '../states/Skeleton';
import { RAIL_LABEL } from './AgentRail';
import { RailBrand } from './Wordmark';

export interface RailSkeletonProps {
  footer?: ReactNode;
}

const ROWS = ['a', 'b', 'c', 'd'];

export function RailSkeleton({ footer }: RailSkeletonProps) {
  return (
    <nav className="rail" aria-label="Agents" aria-busy="true">
      <RailBrand />
      <span className="visually-hidden" role="status">
        Loading agents…
      </span>
      <p className="rail-label" aria-hidden="true">
        {RAIL_LABEL}
      </p>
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
