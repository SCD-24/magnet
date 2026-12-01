import { fireEvent, render, screen } from '@testing-library/react';
import type { RetryReason } from '@magnet/runtime-contracts';
import type { PendingView, Turn } from './chatState';
import { pausedText } from './failureCopy';
import { Thread, type ThreadProps } from './Thread';

const AGENT = { id: 'a1', handle: 'atlas' };
const USER = { id: 'u1', role: 'user', text: 'hello there' } as Turn;

function failure(code: Turn['code'], retryCount = 0): Turn {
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

function renderThread(props: Partial<ThreadProps> = {}) {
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

function pending(phase: PendingView['phase'], retryCount = 0): Partial<ThreadProps> {
  return { streaming: AGENT, pending: { phase, retryCount } };
}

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

  it('shows a stalled card whose Retry resends and Stop waiting cancels', () => {
    const { onRetryTurn, onCancel } = renderThread(pending('stalled'));
    expect(screen.getByRole('group', { name: 'No response from @atlas.' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryTurn).toHaveBeenCalledWith('stalled');
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows a provider failure card with Retry and never raw text', () => {
    const { onRetryTurn } = renderThread({ turns: [USER, failure('provider')] });
    const card = screen.getByRole('group');
    expect(card).toHaveAccessibleName("The model provider didn't respond.");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryTurn).toHaveBeenCalledWith('task-error-T1');
    expect(screen.queryByText(/Error:/)).not.toBeInTheDocument();
  });

  it('shows the no-active-version card with its hint, Retry and the event id under Details', () => {
    const card: Turn = {
      ...failure('no_active_version'),
      id: 'abandoned-M1-a1',
      taskId: undefined,
    };
    const { onRetryTurn } = renderThread({ turns: [USER, { ...card, eventId: 'AB1' }] });
    expect(screen.getByRole('group')).toHaveAccessibleName(
      '@atlas has no active version, so it did not get your message.',
    );
    expect(
      screen.getByText('Nothing was sent to it. Fix the agent, then send your message again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/publish/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryTurn).toHaveBeenCalledWith('abandoned-M1-a1');
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('no_active_version')).toBeInTheDocument();
    expect(screen.getByText('AB1')).toBeInTheDocument();
  });

  it('shows the upstream status under Details and keeps Retry', () => {
    const turn: Turn = { ...failure('provider'), upstreamStatus: 429 };
    const { onRetryTurn } = renderThread({ turns: [USER, turn] });
    expect(screen.queryByText('Upstream status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('Upstream status')).toBeInTheDocument();
    expect(screen.getByText('429')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryTurn).toHaveBeenCalledWith('task-error-T1');
  });

  it('omits the upstream line when the failure has no status', () => {
    renderThread({ turns: [USER, failure('provider')] });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.queryByText('Upstream status')).not.toBeInTheDocument();
  });

  it('shows the budget card with the limit, a link to the budget settings and no Retry', () => {
    const message = "The agent's daily spend limit of $5.00 is reached, so this step was stopped.";
    renderThread({ turns: [USER, { ...failure('budget'), failureMessage: message }] });
    expect(screen.getByRole('group')).toHaveAccessibleName(
      'This agent reached its spending limit.',
    );
    expect(document.querySelector('.failure-body')).toHaveTextContent('daily limit of $5.00');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Budget settings' })).toHaveAttribute(
      'href',
      '/settings#agent-budget',
    );
  });

  it('shows the context card with no Retry and no link: a resend would fail the same way', () => {
    renderThread({ turns: [USER, failure('context_too_long')] });
    expect(screen.getByRole('group')).toHaveAccessibleName('This chat is too long for the model.');
    expect(document.querySelector('.failure-body')).toHaveTextContent(
      'Type /compact to summarise older messages, or start a new chat. Sending the same message again would fail the same way.',
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /settings/i })).not.toBeInTheDocument();
  });

  it('says the provider rate limits for upstream status 429 and keeps the old copy otherwise', () => {
    const view = renderThread({ turns: [USER, { ...failure('provider'), upstreamStatus: 429 }] });
    expect(screen.getByRole('group')).toHaveAccessibleName(
      'The model provider is rate limiting this account or its usage limit is reached.',
    );
    view.unmount();
    renderThread({ turns: [USER, { ...failure('provider'), upstreamStatus: 503 }] });
    expect(screen.getByRole('group')).toHaveAccessibleName("The model provider didn't respond.");
  });

  it('shows the recorded failure message under Details as text, never as HTML', () => {
    const turn: Turn = { ...failure('unknown'), failureMessage: 'bad <b>x</b> thing' };
    const { container } = renderThread({ turns: [USER, turn] });
    expect(screen.queryByText('Message')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('Message')).toBeInTheDocument();
    expect(screen.getByText('bad <b>x</b> thing')).toBeInTheDocument();
    expect(container.querySelector('.failure-details b')).toBeNull();
  });

  it('omits the Message line when the failure recorded none', () => {
    renderThread({ turns: [USER, failure('unknown')] });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.queryByText('Message')).not.toBeInTheDocument();
  });

  it('makes the Details toggle state visible: chevron turns and aria-expanded follows', () => {
    renderThread({ turns: [USER, failure('unknown')] });
    const toggle = screen.getByRole('button', { name: 'Details' });
    const chevron = (): Element | null => toggle.querySelector('.failure-chevron');
    expect(chevron()).not.toBeNull();
    expect(chevron()).not.toHaveClass('failure-chevron-open');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(chevron()).toHaveClass('failure-chevron-open');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(chevron()).not.toHaveClass('failure-chevron-open');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('offers Settings instead of Retry for auth failures', () => {
    renderThread({ turns: [USER, failure('auth')] });
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings/account#model-providers',
    );
  });

  it('expands Details with reason, time and id, and copies them', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderThread({ turns: [USER, failure('no_worker')] });
    const toggle = screen.getByRole('button', { name: 'Details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('no_worker')).toBeInTheDocument();
    expect(screen.getByText('T1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('ID: T1'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('adds the still-failing line after three retries', () => {
    renderThread({ turns: [USER, failure('unknown', 3)] });
    expect(
      screen.getByText('Still failing. Try again later or check service status.'),
    ).toBeInTheDocument();
  });

  it('never adds the still-failing line to a card that has no Retry', () => {
    renderThread({ turns: [USER, failure('context_too_long', 3)] });
    expect(
      screen.queryByText('Still failing. Try again later or check service status.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('disables Retry while a send is in flight', () => {
    renderThread({ turns: [USER, failure('unknown')], resendDisabled: true });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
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
