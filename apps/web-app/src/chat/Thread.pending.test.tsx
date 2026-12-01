import { fireEvent, screen } from '@testing-library/react';
import type { RetryReason } from '@magnet/runtime-contracts';
import type { Turn } from './chatState';
import { pausedText } from './failureCopy';
import { Thread, type ThreadProps } from './Thread';
import { AGENT, pending, renderThread, USER } from './threadPendingFixtures';

describe('Thread pending states', () => {
  it('labels the typing indicator with the agent handle', () => {
    renderThread(pending('thinking'));
    expect(screen.getByRole('img', { name: '@atlas is thinking…' })).toBeInTheDocument();
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent('@atlas is thinking…');
  });

  it('shows Still working with a Stop button that stops the turn', () => {
    const { onCancel } = renderThread(pending('still'));
    expect(screen.getAllByText('Still working…').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Stop @atlas' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it.each(['thinking', 'still'] as const)('offers Stop right away in the %s phase', (phase) => {
    renderThread(pending(phase));
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toHaveTextContent('Stop');
  });

  it('shows Still working text only in the still phase', () => {
    renderThread(pending('thinking'));
    expect(screen.queryByText('Still working…')).not.toBeInTheDocument();
  });

  it('keeps Stop through updates that restart the silence clock', () => {
    const view = renderThread(pending('still'));
    view.rerender(
      <Thread
        turns={[USER]}
        agents={[]}
        replyAgent={AGENT}
        onCancel={view.onCancel}
        {...pending('thinking')}
      />,
    );
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
  });

  it('keeps the typing indicator above Still working', () => {
    renderThread(pending('still'));
    expect(screen.getByRole('img', { name: '@atlas is thinking…' })).toBeInTheDocument();
  });

  it.each([
    ['stopping', 'still', 'Stopping…'],
    ['still', 'stalled', 'Still stopping…'],
  ] as const)('shows %s in place of Stop or the stalled card', (stop, phase, text) => {
    renderThread({ streaming: AGENT, pending: { phase, retryCount: 0, stop } });
    expect(screen.getByRole('status')).toHaveTextContent(text);
    expect(screen.queryByRole('button', { name: 'Stop @atlas' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).not.toBeInTheDocument();
  });

  it('offers no Stop while the running task is not known', () => {
    renderThread({ ...pending('still'), onCancel: undefined });
    expect(screen.queryByRole('button', { name: 'Stop @atlas' })).not.toBeInTheDocument();
  });

  it('shows a failed stop as an error without Retry', () => {
    const error = { id: 'e1', role: 'error', text: 'Error: Nope.', reason: 'stop' } as Turn;
    renderThread({ turns: [USER, error], onResend: jest.fn() });
    expect(screen.getByRole('alert')).toHaveTextContent('Error: Nope.');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('shows the approval wait without Stop or dots', () => {
    renderThread(pending('waiting'));
    expect(screen.getAllByText('Waiting for your approval.').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Stop @atlas' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows the desktop pause with its time, without Stop or dots', () => {
    const since = '2026-01-01T10:42:00.000Z';
    const view = { phase: 'paused' as const, pausedSince: since, retryCount: 0 };
    renderThread({ streaming: AGENT, pending: view });
    expect(screen.getAllByText(pausedText(since)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Still working…')).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows Stopping… rather than the desktop pause once Stop was asked', () => {
    const since = '2026-01-01T10:42:00.000Z';
    const view = { phase: 'paused' as const, pausedSince: since, retryCount: 0 };
    renderThread({ streaming: AGENT, pending: { ...view, stop: 'stopping' as const } });
    const row = document.querySelector('.turn-streaming');
    expect(row).toHaveTextContent('Stopping…');
    expect(row).not.toHaveTextContent(pausedText(since));
  });

  it('announces a stopped turn once in the live region', () => {
    const note = { id: 'n1', role: 'note', text: 'Stopped.' } as Turn;
    renderThread({ turns: [USER, note] });
    expect(screen.getAllByText('Stopped.')).toHaveLength(2);
    expect(document.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });
});

describe('queued turn', () => {
  it('says the message is queued, as a status, without typing dots', () => {
    const { container } = renderThread(pending('queued'));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Queued: waiting for the current task to finish.',
    );
    expect(container.querySelector('.turn-dots')).toBeNull();
  });

  it('still offers Stop', () => {
    const { onCancel } = renderThread(pending('queued'));
    fireEvent.click(screen.getByRole('button', { name: 'Stop @atlas' }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('turn waiting on the user question', () => {
  it('says Waiting for your answer, as plain text without typing dots or Ask for status', () => {
    const { container } = renderThread(pending('question'));
    expect(document.querySelector('.pending-text')).toHaveTextContent('Waiting for your answer.');
    expect(screen.queryByText('Waiting for your approval.')).not.toBeInTheDocument();
    expect(container.querySelector('.turn-dots')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      'Waiting for your answer.',
    );
  });

  it('says why a queued message is held, and still offers Stop', () => {
    const { onCancel } = renderThread({
      streaming: AGENT,
      pending: { phase: 'queued-question', retryCount: 0 },
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Queued: @atlas is waiting for your answer above.',
    );
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      'Queued: @atlas is waiting for your answer above.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Stop @atlas' }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('live step status', () => {
  const retrying = (attempt: number, reason?: RetryReason): Partial<ThreadProps> => ({
    streaming: AGENT,
    pending: {
      phase: 'thinking',
      retryCount: 0,
      status: { kind: 'retrying', attempt, maxAttempts: 6, reason },
    },
  });
  const live = () => document.querySelector('[aria-live="polite"]');

  it.each([
    ['rate_limited', 'The model provider is rate limiting requests. Retrying, attempt 2 of 6…'],
    ['server_error', 'The model provider returned an error. Retrying, attempt 2 of 6…'],
    ['unavailable', 'The model provider is unavailable. Retrying, attempt 2 of 6…'],
    ['stalled', "The model provider isn't responding. Retrying, attempt 2 of 6…"],
    ['other', 'The model call failed. Retrying, attempt 2 of 6…'],
    [undefined, 'The model call failed. Retrying, attempt 2 of 6…'],
  ] as const)('shows the retry text for reason %s', (reason, text) => {
    renderThread(retrying(2, reason));
    expect(screen.getAllByText(text)).toHaveLength(2);
    expect(live()).toHaveTextContent(text);
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
  });

  it.each([
    [90_000, 'Waiting on the model provider, 1 min'],
    [3 * 60_000 + 59_000, 'Waiting on the model provider, 3 min'],
    [5_000, 'Waiting on the model provider, 1 min'],
  ])('shows the waiting text for %i ms', (waitingMs, text) => {
    renderThread({
      streaming: AGENT,
      pending: { phase: 'thinking', retryCount: 0, status: { kind: 'slow', waitingMs } },
    });
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  });

  it('announces the waiting status once, whatever the minute count', () => {
    const slow = (waitingMs: number): Partial<ThreadProps> => ({
      streaming: AGENT,
      pending: { phase: 'thinking', retryCount: 0, status: { kind: 'slow', waitingMs } },
    });
    const view = renderThread(slow(60_000));
    const first = live()?.textContent;
    view.rerender(<Thread turns={[USER]} agents={[]} replyAgent={AGENT} {...slow(240_000)} />);
    expect(first).toBe('Waiting on the model provider.');
    expect(live()).toHaveTextContent(first ?? '');
  });

  it('keeps the announcement unchanged across pings of one attempt and changes it per attempt', () => {
    const view = renderThread(retrying(2, 'stalled'));
    const second = live()?.textContent;
    view.rerender(
      <Thread turns={[USER]} agents={[]} replyAgent={AGENT} {...retrying(2, 'stalled')} />,
    );
    expect(live()?.textContent).toBe(second);
    view.rerender(
      <Thread turns={[USER]} agents={[]} replyAgent={AGENT} {...retrying(3, 'stalled')} />,
    );
    expect(live()?.textContent).toBe(
      "The model provider isn't responding. Retrying, attempt 3 of 6…",
    );
  });

  it('renders as before when there is no status', () => {
    renderThread(pending('thinking'));
    expect(screen.queryByText(/Retrying|Waiting on the model/)).not.toBeInTheDocument();
  });
});
