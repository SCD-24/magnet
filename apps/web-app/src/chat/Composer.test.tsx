import { act, fireEvent, render, screen } from '@testing-library/react';
import { Composer, SEND_NOW_HELP } from './Composer';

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

describe('Composer Send now', () => {
  const sendNow = () => screen.queryByRole('button', { name: 'Send now' });

  it('is offered only with onSendNow, with its help text', () => {
    const view = render(<Composer busy={false} onSend={jest.fn()} />);
    expect(sendNow()).toBeNull();
    view.rerender(<Composer busy={false} onSend={jest.fn()} onSendNow={jest.fn()} />);
    expect(sendNow()).toHaveAttribute('title', SEND_NOW_HELP);
    expect(sendNow()).toBeDisabled();
    type('hi');
    expect(sendNow()).toBeEnabled();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    'sends now on %o+Enter and clears once sent; plain Enter still queues',
    async (modifier) => {
      const onSend = jest.fn();
      const onSendNow = jest.fn().mockResolvedValue(true);
      render(<Composer busy={false} onSend={onSend} onSendNow={onSendNow} />);
      type(' now ');
      await act(async () => fireEvent.keyDown(area(), { key: 'Enter', ...modifier }));
      expect(onSendNow).toHaveBeenCalledWith('now', undefined);
      expect(onSend).not.toHaveBeenCalled();
      expect(area().value).toBe('');
      type('later');
      fireEvent.keyDown(area(), { key: 'Enter' });
      expect(onSend).toHaveBeenCalledWith('later');
    },
  );

  it('offers Send now only for drafts sendNowFor accepts', () => {
    const now = jest.fn();
    const wakesBusy = (text: string) => text.includes('@busy');
    render(<Composer busy={false} onSend={jest.fn()} onSendNow={now} sendNowFor={wakesBusy} />);
    const box = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(box, { target: { value: 'hi' } });
    expect(sendNow()).toBeNull();
    fireEvent.change(box, { target: { value: '@busy hi' } });
    expect(sendNow()).toBeEnabled();
  });

  it('keeps the draft when Send now sent nothing', async () => {
    const onSendNow = jest.fn().mockResolvedValue(false);
    render(<Composer busy={false} onSend={jest.fn()} onSendNow={onSendNow} />);
    type('keep me');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send now' })));
    expect(onSendNow).toHaveBeenCalledWith('keep me', undefined);
    expect(area().value).toBe('keep me');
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

describe('Composer length limit', () => {
  const live = () => screen.getByRole('status');
  const SPLIT = 'Shorten it or split it into two messages.';

  it('shows the keyboard hint and an empty live region for a short draft', () => {
    render(<Composer busy={false} onSend={jest.fn()} />);
    type('a'.repeat(100));
    expect(live()).toBeEmptyDOMElement();
    expect(screen.getByText(/Enter to send/)).toBeInTheDocument();
    expect(area()).not.toHaveAttribute('aria-invalid');
  });

  it('counts near the limit and still sends at exactly the limit', () => {
    const onSend = jest.fn();
    render(<Composer busy={false} onSend={onSend} />);
    type('a'.repeat(8000));
    expect(screen.getByText('8,000 / 8,000')).toBeInTheDocument();
    expect(live()).toHaveTextContent('Close to the limit. 8,000 of 8,000 characters.');
    expect(area()).not.toHaveAttribute('aria-invalid');
    fireEvent.keyDown(area(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('a'.repeat(8000));
  });

  it('announces on a level change only, not on every keystroke', () => {
    render(<Composer busy={false} onSend={jest.fn()} />);
    type('a'.repeat(7200));
    const region = live();
    const watch = new MutationObserver(() => undefined);
    watch.observe(region, { childList: true, characterData: true, subtree: true });
    type('a'.repeat(7300));
    type('a'.repeat(7400));
    expect(watch.takeRecords()).toHaveLength(0);
    expect(region).toHaveTextContent('Close to the limit. 7,200 of 8,000 characters.');
    type('a'.repeat(7000));
    expect(region).toBeEmptyDOMElement();
    watch.disconnect();
  });

  it('over the limit explains it, marks the box invalid and blocks Send, Enter and Send now', () => {
    const onSend = jest.fn();
    const onSendNow = jest.fn().mockResolvedValue(true);
    render(<Composer busy={false} onSend={onSend} onSendNow={onSendNow} />);
    type('a'.repeat(8042));
    expect(screen.getByText('8,042 / 8,000')).toBeInTheDocument();
    expect(area()).toHaveAttribute('aria-invalid', 'true');
    expect(area()).toHaveAccessibleDescription('That message is over 8,000 characters. ' + SPLIT);
    expect(live()).toHaveTextContent(
      'Message is over the limit by 42 characters. That message is over 8,000 characters. ' + SPLIT,
    );
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
    fireEvent.keyDown(area(), { key: 'Enter' });
    fireEvent.keyDown(area(), { key: 'Enter', ctrlKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(onSendNow).not.toHaveBeenCalled();
    expect(area().value).toHaveLength(8042);
    type('short');
    expect(area()).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('says it again when Enter is blocked', () => {
    jest.useFakeTimers();
    try {
      render(<Composer busy={false} onSend={jest.fn()} />);
      type('a'.repeat(8001));
      fireEvent.keyDown(area(), { key: 'Enter' });
      expect(live()).toBeEmptyDOMElement();
      act(() => {
        jest.runAllTimers();
      });
      expect(live()).toHaveTextContent('Message is over the limit by 1 characters.');
    } finally {
      jest.useRealTimers();
    }
  });
});
