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

/**
 * The live tool lines of the pending reply: one per tool, each reading '<tool> — <state>'. The
 * polite live region stays mounted while the reply is pending so each change is announced.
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
              {tool.label} — <span className="tool-progress-state">{STATE_TEXT[tool.state]}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
