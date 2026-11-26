import { fireEvent, render, screen } from '@testing-library/react';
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

  it('keeps focus on the card when the answer replaces the focused button', () => {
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
    const card = screen.getByRole('article', { name: 'Answered' });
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
    expect(screen.getByRole('article', { name: 'Answered' })).toBeVisible();
    expect(screen.getByText('You answered: Production')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
