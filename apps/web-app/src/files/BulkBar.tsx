import { deleteItemsLabel, selectedText } from './manageText';

export interface BulkBarProps {
  count: number;
  onDelete: () => void;
  onClear: () => void;
}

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
