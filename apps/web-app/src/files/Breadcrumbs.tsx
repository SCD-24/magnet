import { forwardRef } from 'react';
import type { Crumb } from './folders';

/** Props of Breadcrumbs. */
export interface BreadcrumbsProps {
  crumbs: readonly Crumb[];
  onOpen: (path: string) => void;
}

interface ItemProps {
  crumb: Crumb;
  last: boolean;
  onOpen: (path: string) => void;
}

const CrumbItem = forwardRef<HTMLSpanElement, ItemProps>(function CrumbItem(
  { crumb, last, onOpen },
  currentRef,
) {
  if (last) {
    return (
      <span ref={currentRef} tabIndex={-1} aria-current="page" className="files-crumb-current">
        {crumb.name}
      </span>
    );
  }
  return (
    <button type="button" className="files-crumb" onClick={() => onOpen(crumb.path)}>
      {crumb.name}
    </button>
  );
});

/**
 * Folder trail: earlier folders are buttons, the current one is plain text that can take focus
 * after the folder changes.
 * @param props - the crumbs and the navigate callback.
 * @returns the navigation landmark.
 */
export const Breadcrumbs = forwardRef<HTMLSpanElement, BreadcrumbsProps>(function Breadcrumbs(
  { crumbs, onOpen },
  currentRef,
) {
  return (
    <nav aria-label="Folder path" className="files-crumbs">
      <ol>
        {crumbs.map((crumb, index) => (
          <li key={crumb.path}>
            <CrumbItem
              ref={currentRef}
              crumb={crumb}
              last={index === crumbs.length - 1}
              onOpen={onOpen}
            />
          </li>
        ))}
      </ol>
    </nav>
  );
});
