import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import type { PendingView } from './chatState';
import { Thread } from './Thread';

const AGENT = { id: 'a1', handle: 'atlas' };
const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const FACTS = {
  startedAt: new Date(T0).toISOString(),
  lastAt: new Date(T0 + 100_000).toISOString(),
  tools: [
    {
      requestId: 'r1',
      label: 'Command',
      state: 'running' as const,
      startedAt: new Date(T0 + 10_000).toISOString(),
    },
  ],
};

function renderPending(pending: Partial<PendingView> & Pick<PendingView, 'phase'>) {
  return render(
    <Thread
      turns={[{ id: 'u1', role: 'user', text: 'hi' }]}
      agents={[]}
      streaming={AGENT}
      pending={{ retryCount: 0, ...pending }}
      onCancel={jest.fn()}
    />,
  );
}

describe('Ask for status', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['thinking', 'still'] as const)('is offered in the %s phase', (phase) => {
    renderPending({ phase, facts: FACTS });
    expect(screen.getByRole('button', { name: 'Ask for status' })).toBeInTheDocument();
  });

  it.each(['queued', 'waiting', 'paused', 'stalled'] as const)('is not offered in %s', (phase) => {
    renderPending({ phase, facts: FACTS, pausedSince: '2026-01-01T10:00:00.000Z' });
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
  });

  it('is not offered while stopping, or without any facts', () => {
    const { unmount } = renderPending({ phase: 'thinking', facts: FACTS, stop: 'stopping' });
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
    unmount();
    renderPending({ phase: 'thinking' });
    expect(screen.queryByRole('button', { name: 'Ask for status' })).not.toBeInTheDocument();
  });

  it('shows a snapshot card that is a status region, not an agent reply', () => {
    jest.spyOn(Date, 'now').mockReturnValue(T0 + 110_000);
    renderPending({ phase: 'thinking', facts: FACTS });
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    const card = screen.getByText(/^Status snapshot · as of/).closest('[role="status"]');
    expect(card).toHaveTextContent('Not a reply from @atlas.');
    expect(card).toHaveTextContent(
      'Running for 1 min 50 s. Now: Command, for 1 min 40 s. Last activity 10 s ago.',
    );
    expect(screen.getByRole('button', { name: 'Refresh' }).closest('[role="status"]')).toBeNull();
  });

  it('keeps the running text five minutes after the last event while a tool runs', () => {
    jest.spyOn(Date, 'now').mockReturnValue(T0 + 400_000);
    renderPending({ phase: 'still', facts: FACTS });
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(screen.getByText(/Now: Command, for 6 min 30 s/)).toBeInTheDocument();
    expect(screen.queryByText(/No activity/)).not.toBeInTheDocument();
  });

  it('replaces the card on Refresh and removes it on Dismiss, returning focus to the button', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(T0 + 110_000);
    renderPending({ phase: 'thinking', facts: FACTS });
    const ask = screen.getByRole('button', { name: 'Ask for status' });
    fireEvent.click(ask);
    now.mockReturnValue(T0 + 135_000);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(screen.getAllByText(/^Status snapshot/)).toHaveLength(1);
    expect(screen.getByText(/Running for 2 min 15 s/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/^Status snapshot/)).not.toBeInTheDocument();
    expect(ask).toHaveFocus();
  });
});

describe('Ask for status with a server reader', () => {
  const AT = '2026-01-01T10:10:00.000Z';
  const running = {
    asOf: AT,
    state: 'queued' as const,
    subject: {
      relation: 'ahead' as const,
      visible: true,
      startedAt: new Date(T0).toISOString(),
      lastEventAt: null,
    },
    current: {
      toolRef: 'shell@1:run',
      action: 'run',
      startedAt: new Date(T0 + 480_000).toISOString(),
    },
    stepsDone: 2,
    stepsFailed: 0,
    approval: null,
  };

  function renderQueued(fetchStatus: jest.Mock, extra: Partial<PendingView> = {}) {
    return render(
      <Thread
        turns={[{ id: 'u1', role: 'user', text: 'hi' }]}
        agents={[]}
        streaming={AGENT}
        pending={{ retryCount: 0, phase: 'queued', askTaskId: 'T2', ...extra }}
        onCancel={jest.fn()}
        onAskStatus={fetchStatus}
      />,
    );
  }

  it('is offered while queued, asks the server for the task and shows the task ahead', async () => {
    const fetchStatus = jest.fn().mockResolvedValue(running);
    renderQueued(fetchStatus);
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(await screen.findByText(/Your message is queued/)).toHaveTextContent(
      'Your message is queued. The task ahead has run for 10 min. Now: Command, for 2 min. Yours starts when it finishes.',
    );
    expect(fetchStatus).toHaveBeenCalledWith('T2');
  });

  it('shows the generic busy line when the task ahead is not visible', async () => {
    const hidden = { ...running, subject: { ...running.subject, visible: false }, current: null };
    renderQueued(jest.fn().mockResolvedValue(hidden));
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(
      await screen.findByText(/The agent is busy with another task that started 10 min ago/),
    ).toBeInTheDocument();
  });

  it('names the agent whose question the queued message waits behind', async () => {
    const question = { askedAt: AT, expiresAt: '2026-01-01T11:00:00.000Z' };
    renderQueued(jest.fn().mockResolvedValue({ ...running, current: null, question }));
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(await screen.findByText(/Your message is queued/)).toHaveTextContent(
      'Your message is queued. @atlas waits for your answer to its question. Yours starts when it finishes.',
    );
  });

  it('says the task just finished', async () => {
    renderQueued(
      jest.fn().mockResolvedValue({ ...running, state: 'finished', subject: null, current: null }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(
      await screen.findByText("That task just finished. The agent's reply is below."),
    ).toBeInTheDocument();
  });

  it('shows Checking… while the read is open, then the error copy after 3 s', async () => {
    jest.useFakeTimers();
    try {
      renderQueued(jest.fn(() => new Promise(() => undefined)));
      fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
      const busy = screen.getByRole('button', { name: 'Checking…' });
      expect(busy).toHaveAttribute('aria-disabled', 'true');
      expect(busy).not.toBeDisabled();
      expect(busy).toHaveAttribute('aria-busy', 'true');
      await act(async () => {
        jest.advanceTimersByTime(3100);
      });
      expect(screen.getByText("Couldn't get the status. Try again.")).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Ask for status' })).toHaveAttribute(
        'aria-disabled',
        'false',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the error copy, never a client guess, when a queued read fails', async () => {
    renderQueued(jest.fn().mockRejectedValue(new Error('429')), { facts: FACTS });
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(await screen.findByText("Couldn't get the status. Try again.")).toBeInTheDocument();
  });

  it('falls back to the client snapshot when a running read fails', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(T0 + 110_000);
    render(
      <Thread
        turns={[{ id: 'u1', role: 'user', text: 'hi' }]}
        agents={[]}
        streaming={AGENT}
        pending={{ retryCount: 0, phase: 'thinking', facts: FACTS, askTaskId: 'T1' }}
        onCancel={jest.fn()}
        onAskStatus={jest.fn().mockRejectedValue(new Error('down'))}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
    expect(await screen.findByText(/Running for 1 min 50 s/)).toBeInTheDocument();
  });

  it('keeps keyboard focus on Ask while the read is open and ignores a second press', async () => {
    let finish: (v: typeof running) => void = () => undefined;
    const fetchStatus = jest.fn(
      () =>
        new Promise<typeof running>((resolve) => {
          finish = resolve;
        }),
    );
    renderQueued(fetchStatus);
    const ask = screen.getByRole('button', { name: 'Ask for status' });
    ask.focus();
    fireEvent.click(ask);
    expect(ask).toHaveFocus();
    fireEvent.click(ask);
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish(running);
    });
    expect(await screen.findByText(/Your message is queued/)).toBeInTheDocument();
    expect(ask).toHaveFocus();
  });

  it('keeps Refresh inactive while a read is open and for 2 s after it started', async () => {
    jest.useFakeTimers();
    try {
      const fetchStatus = jest.fn().mockResolvedValue(running);
      renderQueued(fetchStatus);
      fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
      await act(async () => {
        await Promise.resolve();
      });
      const refresh = screen.getByRole('button', { name: 'Refresh' });
      refresh.focus();
      expect(refresh).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(refresh);
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveFocus();
      await act(async () => {
        jest.advanceTimersByTime(1900);
      });
      fireEvent.click(refresh);
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      await act(async () => {
        jest.advanceTimersByTime(200);
      });
      expect(refresh).toHaveAttribute('aria-disabled', 'false');
      fireEvent.click(refresh);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      await act(async () => {
        await Promise.resolve();
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps Dismiss then Ask inside the 2 s window from reading again', async () => {
    jest.useFakeTimers();
    try {
      const fetchStatus = jest.fn().mockResolvedValue(running);
      renderQueued(fetchStatus);
      fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
      expect(fetchStatus).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the previous card and says the status was just read on a 429', async () => {
    jest.useFakeTimers();
    try {
      const fetchStatus = jest
        .fn()
        .mockResolvedValueOnce(running)
        .mockRejectedValueOnce(new ApiError(429, 'unknown'));
      renderQueued(fetchStatus);
      fireEvent.click(screen.getByRole('button', { name: 'Ask for status' }));
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        jest.advanceTimersByTime(2100);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText('Status was just read. Try again in a moment.')).toBeInTheDocument();
      expect(screen.getByText(/Your message is queued/)).toBeInTheDocument();
      expect(screen.queryByText("Couldn't get the status. Try again.")).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });
});
