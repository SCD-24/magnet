import { render } from '@testing-library/react';
import type { PendingView, Turn } from './chatState';
import { Thread, type ThreadProps } from './Thread';

export const AGENT = { id: 'a1', handle: 'atlas' };
export const USER = { id: 'u1', role: 'user', text: 'hello there' } as Turn;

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

export function pending(phase: PendingView['phase'], retryCount = 0): Partial<ThreadProps> {
  return { streaming: AGENT, pending: { phase, retryCount } };
}
