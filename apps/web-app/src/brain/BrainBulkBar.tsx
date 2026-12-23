const COUNT = new Intl.NumberFormat('en-US');

export interface BrainBulkBarProps {
  selectedCount: number;
  pageCount: number;
  totalMatching: number;
  allPageSelected: boolean;
  onTogglePage: () => void;
  onSelectAllMatching: () => void;
  onClear: () => void;
  onDeleteSelected: () => void;
}

export function BrainBulkBar(props: BrainBulkBarProps) {
  const {
    selectedCount,
    pageCount,
    totalMatching,
    allPageSelected,
    onTogglePage,
    onSelectAllMatching,
    onClear,
    onDeleteSelected,
  } = props;
  if (pageCount === 0) return null;
  const canExpandAll = allPageSelected && selectedCount < totalMatching;
  return (
    <div className="brain-bulk-bar" role="region" aria-label="Bulk selection">
      <label className="brain-bulk-toggle">
        <input type="checkbox" checked={allPageSelected} onChange={onTogglePage} />
        <span>
          {allPageSelected ? 'Deselect page' : `Select page (${COUNT.format(pageCount)})`}
        </span>
      </label>
      {selectedCount > 0 && (
        <div className="brain-bulk-actions">
          <span className="brain-bulk-count">{`${COUNT.format(selectedCount)} selected`}</span>
          {canExpandAll && (
            <button type="button" className="button button-sm" onClick={onSelectAllMatching}>
              {`Select all ${COUNT.format(totalMatching)} matching`}
            </button>
          )}
          <button type="button" className="button button-sm" onClick={onClear}>
            Clear
          </button>
          <button
            type="button"
            className="button button-danger button-sm"
            onClick={onDeleteSelected}
          >
            {`Delete selected (${COUNT.format(selectedCount)})`}
          </button>
        </div>
      )}
    </div>
  );
}
