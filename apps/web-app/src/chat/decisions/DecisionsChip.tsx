import { forwardRef } from 'react';
import { CHIP_LABEL, PANEL_ID } from './decisionsText';

interface ChipProps {
  count: number | null;
  open: boolean;
  onToggle: () => void;
}

export const DecisionsChip = forwardRef<HTMLButtonElement, ChipProps>(function DecisionsChip(
  { count, open, onToggle },
  ref,
) {
  return (
    <button
      type="button"
      ref={ref}
      className="button button-sm decisions-chip"
      aria-expanded={open}
      aria-controls={PANEL_ID}
      onClick={onToggle}
    >
      {CHIP_LABEL}
      {count !== null && <span className="settings-filter-count">{count}</span>}
    </button>
  );
});
