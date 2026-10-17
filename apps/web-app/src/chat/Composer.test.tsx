import { fireEvent, render, screen } from '@testing-library/react';
import { Composer } from './Composer';

function area(): HTMLTextAreaElement {
  return screen.getByRole('textbox') as HTMLTextAreaElement;
}

function type(text: string): void {
  fireEvent.change(area(), { target: { value: text } });
}

describe('Composer', () => {
  it('sends trimmed text on Enter and clears', () => {
    const onSend = jest.fn();
    render(<Composer busy={false} onSend={onSend} />);
    type('  hello  ');
    fireEvent.keyDown(area(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('hello');
    expect(area().value).toBe('');
  });

  it('does not send on Shift+Enter', () => {
    const onSend = jest.fn();
    render(<Composer busy={false} onSend={onSend} />);
    type('hello');
    fireEvent.keyDown(area(), { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('disables Send while busy', () => {
    render(<Composer busy onSend={jest.fn()} />);
    type('hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

describe('Composer layout', () => {
  it('labels the textarea with aria-label and has no visible label', () => {
    const { container } = render(<Composer busy={false} onSend={jest.fn()} />);
    expect(area()).toHaveAttribute('aria-label', 'Message');
    expect(container.querySelector('label')).toBeNull();
  });

  it('shows the agent handle in the placeholder', () => {
    render(<Composer busy={false} onSend={jest.fn()} handle="@dev" />);
    expect(area()).toHaveAttribute('placeholder', 'Message @dev…');
  });

  it('keeps Send inside the same box as the textarea and disabled when empty', () => {
    const { container } = render(<Composer busy={false} onSend={jest.fn()} />);
    const box = container.querySelector('.composer-box') as HTMLElement;
    const send = screen.getByRole('button', { name: 'Send' });
    expect(box).toContainElement(area());
    expect(box).toContainElement(send);
    expect(send).toBeDisabled();
    type('hi');
    expect(send).toBeEnabled();
  });

  it('shows the keyboard hint', () => {
    render(<Composer busy={false} onSend={jest.fn()} />);
    expect(screen.getByText('Enter to send, Shift+Enter for newline')).toBeInTheDocument();
  });
});

describe('Composer draft', () => {
  it('fills and focuses the textarea without sending', () => {
    const onSend = jest.fn();
    render(<Composer busy={false} onSend={onSend} draft={{ text: 'Try this', nonce: 1 }} />);
    expect(area().value).toBe('Try this');
    expect(area()).toHaveFocus();
    expect(area().selectionStart).toBe('Try this'.length);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('replaces the text when the nonce changes', () => {
    const onSend = jest.fn();
    const view = render(
      <Composer busy={false} onSend={onSend} draft={{ text: 'one', nonce: 1 }} />,
    );
    view.rerender(<Composer busy={false} onSend={onSend} draft={{ text: 'two', nonce: 2 }} />);
    expect(area().value).toBe('two');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps user edits when re-rendered with the same nonce', () => {
    const onSend = jest.fn();
    const view = render(
      <Composer busy={false} onSend={onSend} draft={{ text: 'one', nonce: 1 }} />,
    );
    type('edited');
    view.rerender(<Composer busy={false} onSend={onSend} draft={{ text: 'one', nonce: 1 }} />);
    expect(area().value).toBe('edited');
  });
});

describe('Composer focus', () => {
  it('does not take focus by default', () => {
    render(<Composer busy={false} onSend={jest.fn()} />);
    expect(screen.getByLabelText('Message')).not.toHaveFocus();
  });

  it('focuses the message box on mount when focusOnMount is set', () => {
    render(<Composer busy={false} onSend={jest.fn()} focusOnMount />);
    expect(screen.getByLabelText('Message')).toHaveFocus();
  });
});
