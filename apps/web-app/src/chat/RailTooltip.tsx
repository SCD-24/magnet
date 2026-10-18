import { useCallback, useEffect, useState, type FocusEvent, type PointerEvent } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';

/** The tooltip being shown: its text and the fixed-position anchor beside the row. */
export interface RailTip {
  id: string;
  text: string;
  /** Viewport y of the row's vertical centre. */
  top: number;
  /** Viewport x of the row's right edge. */
  left: number;
}

/** Event handlers a rail row takes to show the tooltip on hover and focus. */
export interface RailTipHandlers {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

/** State and per-row handlers of the rail tooltip. */
export interface RailTooltipControl {
  tip: RailTip | null;
  handlers: (agent: Agent) => RailTipHandlers;
  /** Handlers for a row that is not an agent, with its own id and text. */
  labelHandlers: (id: string, text: string) => RailTipHandlers;
}

const HALF = 0.5;

function tipFor(id: string, text: string, row: HTMLElement): RailTip {
  const box = row.getBoundingClientRect();
  return {
    id,
    text,
    top: box.top + box.height * HALF,
    left: box.right,
  };
}

/** Hides the tooltip on Escape while it is shown. */
function useEscapeDismiss(shown: boolean, hide: () => void): void {
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') hide();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [shown, hide]);
}

/**
 * Hover and focus tooltip state for the rail rows. Touch presses do not show it, and Escape
 * dismisses it.
 * @returns the current tooltip and a handler factory for the rows.
 */
export function useRailTooltip(): RailTooltipControl {
  const [tip, setTip] = useState<RailTip | null>(null);
  const hide = useCallback(() => setTip(null), []);
  useEscapeDismiss(tip !== null, hide);
  const labelHandlers = useCallback(
    (id: string, text: string): RailTipHandlers => ({
      onPointerEnter: (event) => {
        if (event.pointerType !== 'touch') setTip(tipFor(id, text, event.currentTarget));
      },
      onPointerLeave: hide,
      onFocus: (event) => setTip(tipFor(id, text, event.currentTarget)),
      onBlur: hide,
    }),
    [hide],
  );
  const handlers = useCallback(
    (agent: Agent) => labelHandlers(agent.id, formatHandle(agent.handle)),
    [labelHandlers],
  );
  return { tip, handlers, labelHandlers };
}

/** Props of RailTooltip. */
export interface RailTooltipProps {
  tip: RailTip | null;
}

/**
 * The handle label beside a rail row. It is shown by CSS only where the rail is icons (tablet
 * widths); the row's accessible name already carries the handle.
 * @param props - the tooltip to show, or null.
 * @returns the tooltip, or nothing.
 */
export function RailTooltip({ tip }: RailTooltipProps) {
  if (!tip) return null;
  return (
    <div role="tooltip" className="rail-tooltip" style={{ top: tip.top, left: tip.left }}>
      {tip.text}
    </div>
  );
}
