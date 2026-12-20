import { useCallback, useEffect, useState, type FocusEvent, type PointerEvent } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';

export interface RailTip {
  id: string;
  text: string;
  top: number;
  left: number;
}

export interface RailTipHandlers {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

export interface RailTooltipControl {
  tip: RailTip | null;
  handlers: (agent: Agent) => RailTipHandlers;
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

export interface RailTooltipProps {
  tip: RailTip | null;
}

export function RailTooltip({ tip }: RailTooltipProps) {
  if (!tip) return null;
  return (
    <div role="tooltip" className="rail-tooltip" style={{ top: tip.top, left: tip.left }}>
      {tip.text}
    </div>
  );
}
