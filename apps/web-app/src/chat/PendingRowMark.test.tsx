import { render } from '@testing-library/react';
import type { Agent } from '../api';
import type { PendingView } from './chatState';
import { pendingMarkState } from './pendingMark';
import { PendingRow } from './PendingTurns';

const AGENT = { id: 'a1', handle: 'bolt' } as Agent;
const view = (extra: Partial<PendingView> = {}): PendingView => ({
  phase: 'thinking',
  retryCount: 0,
  ...extra,
});
const tool = (state: 'running' | 'done') => ({ requestId: 'R', label: 'Command', state });

describe('pendingMarkState', () => {
  it('thinks by default and while the model runs', () => {
    expect(pendingMarkState(undefined)).toBe('thinking');
    expect(pendingMarkState(view())).toBe('thinking');
    expect(pendingMarkState(view({ phase: 'still' }))).toBe('thinking');
    expect(pendingMarkState(view({ tools: [tool('done')] }))).toBe('thinking');
  });

  it('works while a tool runs', () => {
    expect(pendingMarkState(view({ tools: [tool('done'), tool('running')] }))).toBe('working');
  });

  it('waits on an approval, a question or the user at the desktop', () => {
    expect(pendingMarkState(view({ phase: 'waiting' }))).toBe('waiting');
    expect(pendingMarkState(view({ phase: 'question' }))).toBe('waiting');
    expect(pendingMarkState(view({ phase: 'paused', pausedSince: '2026-01-01T00:00:00Z' }))).toBe(
      'waiting',
    );
  });

  it('stays still while queued and while stopping', () => {
    expect(pendingMarkState(view({ phase: 'queued' }))).toBeUndefined();
    expect(pendingMarkState(view({ phase: 'queued-question' }))).toBeUndefined();
    expect(pendingMarkState(view({ stop: 'stopping' }))).toBeUndefined();
  });
});

describe('PendingRow avatar', () => {
  it('draws the state on the row avatar', () => {
    const { container } = render(
      <ul>
        <PendingRow agent={AGENT} pending={view({ phase: 'waiting' })} />
      </ul>,
    );
    expect(container.querySelector('svg.agent-avatar')).toHaveAttribute('data-state', 'waiting');
  });
});
