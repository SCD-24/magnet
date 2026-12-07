import { deleteItemsLabel, selectedText } from './manageText';

/** Props of BulkBar. */
export interface BulkBarProps {
  /** Rows selected. */
  count: number;
  onDelete: () => void;
  onClear: () => void;
}

/**
 * The bar over the table while rows are selected: the count, Delete N items and Clear. The count
 * line stays mounted, empty, so screen readers hear it change.
 * @param props - the count and callbacks.
 * @returns the bar.
 */
export function BulkBar({ count, onDelete, onClear }: BulkBarProps) {
  const active = count > 0;
  return (
    <div className={active ? 'files-bulk' : 'files-bulk files-bulk-idle'}>
      <p className="files-bulk-count" aria-live="polite">
        {active ? selectedText(count) : ''}
      </p>
      {active && (
        <div className="files-bulk-actions">
          <button type="button" className="button button-danger" onClick={onDelete}>
            {deleteItemsLabel(count)}
          </button>
          <button type="button" className="button" aria-label="Clear selection" onClick={onClear}>
            Clear
          </button>
        </div>
      )}
    </div>
  );
}
