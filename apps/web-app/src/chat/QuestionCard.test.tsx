import { act, fireEvent, render, screen } from '@testing-library/react';
import { QuestionCard, type QuestionCardProps } from './QuestionCard';

const OPTIONS = [
  { id: 'a', label: 'Staging', description: 'Safe to retry.' },
  { id: 'b', label: 'Production' },
];

function setup(extra: Partial<QuestionCardProps> = {}) {
  const onAnswer = jest.fn();
  render(
    <ul>
      <QuestionCard
        id="q1"
        handle="@atlas"
        question="Where should I deploy?"
        options={OPTIONS}
        phase="idle"
        onAnswer={onAnswer}
        {...extra}
      />
    </ul>,
  );
  return onAnswer;
}

describe('QuestionCard', () => {
  it('names the card after the agent and shows the question and options', () => {
    setup();
    expect(screen.getByRole('article', { name: '@atlas has a question' })).toBeVisible();
    expect(screen.getByRole('radiogroup', { name: 'Where should I deploy?' })).toBeVisible();
    expect(screen.getByRole('radio', { name: /Staging/ })).not.toBeChecked();
    expect(screen.getByText('Safe to retry.')).toBeVisible();
  });

  it('keeps Send answer disabled until an option is picked, then sends one id', () => {
    const onAnswer = setup();
    const send = screen.getByRole('button', { name: 'Send answer' });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'Production' }));
    fireEvent.click(screen.getByRole('radio', { name: /Staging/ }));
    fireEvent.click(send);
    expect(onAnswer).toHaveBeenCalledWith(['a']);
  });

  it('lets the user pick several options when multiple is set', () => {
    const onAnswer = setup({ multiple: true });
    fireEvent.click(screen.getByRole('checkbox', { name: /Staging/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Production' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Staging/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(onAnswer).toHaveBeenCalledWith(['b']);
  });

  it('disables everything while sending', () => {
    setup({ phase: 'submitting' });
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Production' })).toBeDisabled();
  });

  it('announces an error and keeps the options usable', () => {
    setup({ phase: 'error', error: 'This question expired.' });
    expect(screen.getByRole('alert')).toHaveTextContent('This question expired.');
    expect(screen.getByRole('radio', { name: 'Production' })).toBeEnabled();
  });

  it('falls back to a fixed sentence when the error has no text', () => {
    setup({ phase: 'error' });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not send your answer. Try again.');
  });

  it('takes focus when the user sent the answer and focus fell to the page', () => {
    const props = {
      id: 'q1',
      handle: '@atlas',
      question: 'Where?',
      options: OPTIONS,
      onAnswer: jest.fn(),
    };
    const view = render(
      <ul>
        <QuestionCard {...props} phase="submitting" />
      </ul>,
    );
    screen.getByRole('radio', { name: 'Production' }).focus();
    view.rerender(
      <ul>
        <QuestionCard {...props} phase="answered" answeredIds={['b']} />
      </ul>,
    );
    const card = screen.getByRole('article', { name: "@atlas's question was answered" });
    expect(card).toHaveFocus();
    expect(card).toHaveAccessibleDescription('You answered: Production');
  });

  it('does not take focus when it mounts already answered', () => {
    setup({ phase: 'answered', answeredIds: ['b'] });
    expect(document.body).toHaveFocus();
  });

  it('lists answered labels in option order and never shows a raw id', () => {
    setup({ phase: 'answered', multiple: true, answeredIds: ['b', 'zzz', 'a'] });
    expect(screen.getByText('You answered: Staging, Production')).toBeVisible();
  });

  it('shows the chosen labels once answered, without controls', () => {
    setup({ phase: 'answered', answeredIds: ['b'] });
    expect(screen.getByRole('article', { name: "@atlas's question was answered" })).toBeVisible();
    expect(screen.getByText('You answered: Production')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('shows when an open question expires, in words', () => {
    const now = Date.parse('2030-01-01T00:00:00Z');
    setup({ expiresAt: '2030-01-01T02:00:00Z', now });
    expect(screen.getByText('Expires in 2 hours.')).toBeVisible();
  });

  it('shows no deadline line when none is given or it cannot be read', () => {
    setup({ expiresAt: 'soon' });
    expect(screen.queryByText(/Expire/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Send answer' })).toHaveAccessibleDescription(
      'Where should I deploy?',
    );
  });

  it('warns but keeps the controls usable once the deadline has passed on this clock', () => {
    const now = Date.parse('2030-01-01T00:00:00Z');
    const onAnswer = setup({ expiresAt: '2029-12-31T23:00:00Z', now });
    expect(screen.getByText('Expiry time passed. Your answer may not be accepted.')).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: 'Production' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(onAnswer).toHaveBeenCalledWith(['b']);
  });

  it('shows an expired card without controls and moves focus to it', () => {
    const props = {
      id: 'q1',
      handle: '@atlas',
      question: 'Where?',
      options: OPTIONS,
      onAnswer: jest.fn(),
    };
    const view = render(
      <ul>
        <QuestionCard {...props} phase="idle" />
      </ul>,
    );
    screen.getByRole('radio', { name: 'Production' }).focus();
    view.rerender(
      <ul>
        <QuestionCard {...props} phase="expired" />
      </ul>,
    );
    const card = screen.getByRole('article', { name: "@atlas's question expired" });
    expect(card).toHaveFocus();
    expect(card).toHaveAccessibleDescription(
      'This question expired. It can no longer be answered.',
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('shows a closed card, not an expired one, when the server only says not found', () => {
    setup({ phase: 'closed' });
    const card = screen.getByRole('article', { name: "@atlas's question is closed" });
    expect(card).toHaveAccessibleDescription(
      'This question is closed. It can no longer be answered.',
    );
    expect(screen.queryByText(/expired/i)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('keeps one live region that the expired text is written into', () => {
    const props = {
      id: 'q1',
      handle: '@atlas',
      question: 'Where?',
      options: OPTIONS,
      onAnswer: jest.fn(),
    };
    const view = render(
      <ul>
        <QuestionCard {...props} phase="idle" />
      </ul>,
    );
    const region = document.getElementById('question-q1-status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();
    view.rerender(
      <ul>
        <QuestionCard {...props} phase="expired" />
      </ul>,
    );
    expect(document.getElementById('question-q1-status')).toBe(region);
    expect(region).toHaveTextContent('This question expired. It can no longer be answered.');
  });

  it('does not pull focus when a card expires while focus is elsewhere', () => {
    const props = {
      id: 'q1',
      handle: '@atlas',
      question: 'Where?',
      options: OPTIONS,
      onAnswer: jest.fn(),
    };
    const view = render(
      <div>
        <button type="button">Composer</button>
        <ul>
          <QuestionCard {...props} phase="idle" />
        </ul>
      </div>,
    );
    screen.getByRole('button', { name: 'Composer' }).focus();
    view.rerender(
      <div>
        <button type="button">Composer</button>
        <ul>
          <QuestionCard {...props} phase="expired" />
        </ul>
      </div>,
    );
    expect(screen.getByRole('button', { name: 'Composer' })).toHaveFocus();
  });

  it('does not take focus when nothing was focused and the server expires the card', () => {
    const props = {
      id: 'q1',
      handle: '@atlas',
      question: 'Where?',
      options: OPTIONS,
      onAnswer: jest.fn(),
    };
    const view = render(
      <ul>
        <QuestionCard {...props} phase="idle" />
      </ul>,
    );
    view.rerender(
      <ul>
        <QuestionCard {...props} phase="expired" />
      </ul>,
    );
    expect(document.body).toHaveFocus();
  });

  it('ties the deadline to the Send button for screen readers', () => {
    setup({ expiresAt: '2030-01-01T02:00:00Z', now: Date.parse('2030-01-01T00:00:00Z') });
    expect(screen.getByRole('button', { name: 'Send answer' })).toHaveAccessibleDescription(
      'Where should I deploy? Expires in 2 hours.',
    );
  });

  it('refreshes the deadline line each minute when the clock is not fixed', () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('2030-01-01T00:00:00Z'));
    try {
      setup({ expiresAt: '2030-01-01T00:02:00Z' });
      expect(screen.getByText('Expires in 2 minutes.')).toBeVisible();
      act(() => {
        jest.advanceTimersByTime(180000);
      });
      expect(
        screen.getByText('Expiry time passed. Your answer may not be accepted.'),
      ).toBeVisible();
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves focus where it is when another control has it after the user sent', () => {
    const props = {
      id: 'q1',
      handle: '@atlas',
      question: 'Where?',
      options: OPTIONS,
      onAnswer: jest.fn(),
    };
    const view = render(
      <div>
        <button type="button">Composer</button>
        <ul>
          <QuestionCard {...props} phase="submitting" />
        </ul>
      </div>,
    );
    screen.getByRole('button', { name: 'Composer' }).focus();
    view.rerender(
      <div>
        <button type="button">Composer</button>
        <ul>
          <QuestionCard {...props} phase="answered" answeredIds={['b']} />
        </ul>
      </div>,
    );
    expect(screen.getByRole('button', { name: 'Composer' })).toHaveFocus();
  });
});
