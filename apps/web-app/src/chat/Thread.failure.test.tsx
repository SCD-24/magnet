import { fireEvent, screen } from '@testing-library/react';
import type { Turn } from './chatState';
import { failure, pending, renderThread, USER } from './threadPendingFixtures';

describe('Thread pending states', () => {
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

  it('shows the too-many-tools card with the warning edge, its hint, no Retry and no link', () => {
    const recorded = 'This agent has 130 tools for one model call; the limit is 128.';
    renderThread({ turns: [USER, { ...failure('too_many_tools'), failureMessage: recorded }] });
    const group = screen.getByRole('group');
    expect(group).toHaveAccessibleName(
      '@atlas has too many tools switched on, so it could not answer.',
    );
    expect(group).toHaveClass('failure-card-config');
    expect(document.querySelector('.failure-body')).toHaveTextContent(
      'Turn off tools it does not need, or remove a setup, in the agent details. Until you do, asking again fails the same way.',
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(/130 tools/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText(/130 tools/)).toBeInTheDocument();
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
});
