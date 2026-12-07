import type { MouseEvent } from 'react';
import type { CheckState } from './useSelection';

const CHECK_PATH = 'M3.5 8.5l3 3l6-7';
const DASH_PATH = 'M4 8h8';

/** The tick or the dash drawn inside the box; nothing when unchecked. */
function Mark({ state }: { state: CheckState }) {
  if (state === 'false') return null;
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        d={state === 'true' ? CHECK_PATH : DASH_PATH}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Props of SelectBox. */
export interface SelectBoxProps {
  /** Accessible name, e.g. `Select report.txt`. */
  label: string;
  state: CheckState;
  /** Called with whether Shift was held. */
  onToggle: (shift: boolean) => void;
}

/**
 * A checkbox for selecting rows: a button with role checkbox, so Space and Enter toggle it and
 * select-all can be `mixed`.
 * @param props - label, state and the toggle callback.
 * @returns the checkbox.
 */
export function SelectBox({ label, state, onToggle }: SelectBoxProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state}
      aria-label={label}
      className="files-check"
      onClick={(event: MouseEvent) => onToggle(event.shiftKey)}
    >
      <span className="files-check-box">
        <Mark state={state} />
      </span>
    </button>
  );
}
