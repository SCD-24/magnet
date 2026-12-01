import { render } from '@testing-library/react';
import type { PendingView, Turn } from './chatState';
import { Thread, type ThreadProps } from './Thread';

export const AGENT = { id: 'a1', handle: 'atlas' };
export const USER = { id: 'u1', role: 'user', text: 'hello there' } as Turn;

/**
 * A failed agent turn for one error code, as the thread renders it.
 * @param code - the failure code the card keys on.
 * @param retryCount - how many retries the turn has already had.
 * @returns the failure turn.
 */
export function failure(code: Turn['code'], retryCount = 0): Turn {
  return {
    id: 'task-error-T1',
    role: 'failure',
    text: '',
    code,
    taskId: 'T1',
    userTurnId: 'u1',
    retryCount,
    at: '2026-01-01T10:00:00.000Z',
  };
}

/**
 * Renders a thread with one user turn and a reply agent, plus mock callbacks.
 * @param props - overrides for the thread props.
 * @returns the render result with the mock callbacks.
 */
export function renderThread(props: Partial<ThreadProps> = {}) {
  const onRetryTurn = jest.fn();
  const onCancel = jest.fn();
  const view = render(
    <Thread
      turns={[USER]}
      agents={[]}
      replyAgent={AGENT}
      onRetryTurn={onRetryTurn}
      onCancel={onCancel}
      {...props}
    />,
  );
  return { ...view, onRetryTurn, onCancel };
}

/**
 * Thread props that put the reply agent into one pending phase.
 * @param phase - the pending phase to show.
 * @param retryCount - retries so far.
 * @returns the streaming and pending props.
 */
export function pending(phase: PendingView['phase'], retryCount = 0): Partial<ThreadProps> {
  return { streaming: AGENT, pending: { phase, retryCount } };
}
