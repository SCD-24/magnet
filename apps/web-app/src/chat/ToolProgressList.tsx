import type { ToolTarget } from '@magnet/runtime-contracts';
import { useId, useState } from 'react';
import type { ToolProgressItem, ToolState } from './chatTypes';

const STATE_TEXT: Record<ToolState, string> = {
  running: 'running',
  waiting: 'waiting for approval',
  done: 'done',
  failed: 'failed',
  denied: 'denied',
  expired: 'expired',
  stopped: 'stopped',
  paused: 'paused, you have control',
};

/** A click's value, 'x,y button N'; a move's is the bare 'x,y'. */
const CLICK_VALUE = /^(-?\d+),(-?\d+) button [123]$/;
const MOVE_VALUE = /^(-?\d+),(-?\d+)$/;
/** 'direction', then the amount and the position when given. */
const SCROLL_VALUE = /^((?:up|down|left|right)(?: -?\d+)?)(?: at (-?\d+),(-?\d+))?$/;
const TYPED_VALUE = /^(\d+) characters$/;

/** A pointer target in words; an unexpected value stays as it is. */
function pointText(value: string): string {
  const click = CLICK_VALUE.exec(value);
  const point = click ?? MOVE_VALUE.exec(value);
  if (!point) return value;
  const [, x, y] = point;
  return `${click ? 'Clicked' : 'Moved to'} ${x}, ${y}`;
}

/** A scroll target in words; an unexpected value stays as it is. */
function scrollText(value: string): string {
  const scroll = SCROLL_VALUE.exec(value);
  if (!scroll) return value;
  const [, move, x, y] = scroll;
  return x === undefined ? `Scrolled ${move}` : `Scrolled ${move} at ${x}, ${y}`;
}

/** A typed-text length in words; an unexpected value stays as it is. */
function typedText(value: string): string {
  const count = TYPED_VALUE.exec(value)?.[1];
  if (count === undefined) return value;
  return `Typed ${count} ${count === '1' ? 'character' : 'characters'}`;
}

/** Wording by target kind; the kinds absent here (path, url, query) show their value as it is. */
const TARGET_TEXT: Partial<Record<ToolTarget['kind'], (value: string) => string>> = {
  command: (value) => `$ ${value}`,
  point: pointText,
  scroll: scrollText,
  keys: (value) => `Pressed ${value}`,
  text_length: typedText,
};

/** The line's words, '<tool> — <state>'. */
function LineText({ tool }: { tool: ToolProgressItem }) {
  return (
    <>
      {tool.label} — <span className="tool-progress-state">{STATE_TEXT[tool.state]}</span>
    </>
  );
}

/**
 * A line that opens to show what its call acts on, collapsed at first. The detail opts out of the
 * surrounding live region, so opening it announces nothing; it is plain text, never a link.
 * @param props - the tool line and its target.
 * @returns the toggle and its detail.
 */
function TargetDisclosure({ tool, target }: { tool: ToolProgressItem; target: ToolTarget }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  return (
    <>
      <button
        type="button"
        className="tool-progress-toggle"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        <span className="tool-progress-chevron" aria-hidden="true" />
        <span>
          <LineText tool={tool} />
        </span>
      </button>
      <div id={detailId} className="tool-progress-detail" aria-live="off" hidden={!open}>
        {open && (TARGET_TEXT[target.kind]?.(target.value) ?? target.value)}
      </div>
    </>
  );
}

/**
 * The live tool lines of the pending reply: one per tool, each reading '<tool> — <state>'; a line
 * with a target can be opened to show it. The polite live region stays mounted while the reply is
 * pending so each change is announced.
 * @param props - the tools, in start order; none renders an empty region.
 * @returns the progress region.
 */
export function ToolProgressList({ tools }: { tools?: ToolProgressItem[] }) {
  return (
    <div className="tool-progress" aria-live="polite">
      {tools && tools.length > 0 && (
        <ul className="tool-progress-list" aria-label="Tool progress">
          {tools.map((tool) => (
            <li key={tool.requestId} className="tool-progress-item" data-state={tool.state}>
              {tool.target ? (
                <TargetDisclosure tool={tool} target={tool.target} />
              ) : (
                <LineText tool={tool} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
