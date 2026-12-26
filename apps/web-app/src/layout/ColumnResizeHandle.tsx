import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { clampWidth } from './columnWidths';

const KEY_STEP = 16;
const KEY_STEP_LARGE = 48;

export interface ColumnResizeHandleProps {
  edge: 'left' | 'right';
  label: string;
  value: number;
  min: number;
  max: number;
  offsetCssVar: string;
  onChange: (next: number) => void;
  onReset: () => void;
  onDragStateChange?: (dragging: boolean) => void;
}

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
}

function directionFor(edge: 'left' | 'right'): 1 | -1 {
  return edge === 'left' ? 1 : -1;
}

function nextWidthForKey(
  event: KeyboardEvent,
  props: Pick<ColumnResizeHandleProps, 'edge' | 'value' | 'min' | 'max'>,
): number | 'reset' | undefined {
  const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
  const dir = directionFor(props.edge);
  if (event.key === 'ArrowRight') return clampWidth(props.value + step * dir, props.min, props.max);
  if (event.key === 'ArrowLeft') return clampWidth(props.value - step * dir, props.min, props.max);
  if (event.key === 'Home') return props.min;
  if (event.key === 'End') return props.max;
  if (event.key === 'Enter') return 'reset';
  return undefined;
}

export function ColumnResizeHandle(props: ColumnResizeHandleProps) {
  const { edge, label, value, min, max, offsetCssVar, onChange, onReset, onDragStateChange } =
    props;
  const dragRef = useRef<DragState | null>(null);
  const onDragStateChangeRef = useRef(onDragStateChange);
  onDragStateChangeRef.current = onDragStateChange;
  const [dragging, setDragging] = useState(false);

  useEffect(
    () => () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      onDragStateChangeRef.current?.(false);
    },
    [],
  );

  const endDrag = (target?: HTMLDivElement, pointerId?: number): void => {
    const active = dragRef.current;
    if (!active) return;
    if (pointerId !== undefined && active.pointerId !== pointerId) return;
    dragRef.current = null;
    if (target && pointerId !== undefined && target.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
    setDragging(false);
    onDragStateChange?.(false);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: value };
    setDragging(true);
    onDragStateChange?.(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const delta = (event.clientX - active.startX) * directionFor(edge);
    onChange(clampWidth(active.startWidth + delta, min, max));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const outcome = nextWidthForKey(event, { edge, value, min, max });
    if (outcome === undefined) return;
    event.preventDefault();
    if (outcome === 'reset') onReset();
    else onChange(outcome);
  };

  const style = { '--resizer-offset': `var(${offsetCssVar})` } as CSSProperties;

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={`${String(Math.round(value))} pixels wide`}
      className={`column-resizer column-resizer-${edge}`}
      data-dragging={dragging ? 'true' : undefined}
      style={style}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => endDrag(event.currentTarget, event.pointerId)}
      onPointerCancel={(event) => endDrag(event.currentTarget, event.pointerId)}
      onLostPointerCapture={(event) => endDrag(event.currentTarget, event.pointerId)}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
