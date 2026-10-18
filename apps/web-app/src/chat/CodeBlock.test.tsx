import { act, fireEvent, render, screen } from '@testing-library/react';
import { CopyAnnouncerProvider, useCopyMessage } from './copyAnnouncer';
import { CodeBlock } from './CodeBlock';
import { ReplyActions } from './ReplyActions';
import { COPY_FEEDBACK_MS } from './useCopy';

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

afterEach(() => {
  jest.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
  window.getSelection()?.removeAllRanges();
});

function Region() {
  return <div aria-live="polite">{useCopyMessage()}</div>;
}

function live(container: HTMLElement): HTMLElement {
  return container.querySelector('[aria-live="polite"]') as HTMLElement;
}

describe('CodeBlock', () => {
  it('shows the language, or text, in the header', () => {
    const { rerender } = render(<CodeBlock code="a" language="sh" />);
    expect(screen.getByText('sh')).toHaveClass('code-block-lang');
    rerender(<CodeBlock code="a" />);
    expect(screen.getByText('text')).toHaveClass('code-block-lang');
    expect(screen.getByRole('button', { name: 'Copy code' })).toHaveAttribute('type', 'button');
  });

  it('copies the exact code, then shows Copied for 2s and announces it', async () => {
    jest.useFakeTimers();
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    const { container } = render(
      <CopyAnnouncerProvider>
        <Region />
        <CodeBlock code={'line1\nline2'} language="sh" />
      </CopyAnnouncerProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy sh code' }));
    });
    expect(writeText).toHaveBeenCalledWith('line1\nline2');
    expect(screen.getByRole('button')).toHaveTextContent('Copied');
    expect(live(container)).toHaveTextContent('Copied');
    act(() => jest.advanceTimersByTime(COPY_FEEDBACK_MS));
    expect(screen.getByRole('button')).toHaveTextContent('Copy');
    expect(screen.getByRole('button')).not.toHaveTextContent('Copied');
    expect(live(container)).toBeEmptyDOMElement();
  });

  it("on failure shows Couldn't copy, selects the code and announces it", async () => {
    setClipboard(jest.fn().mockRejectedValue(new Error('denied')));
    const { container } = render(
      <CopyAnnouncerProvider>
        <Region />
        <CodeBlock code="npm test" />
      </CopyAnnouncerProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    });
    expect(screen.getByRole('button')).toHaveTextContent("Couldn't copy");
    expect(window.getSelection()?.toString()).toBe('npm test');
    expect(live(container)).toHaveTextContent("Couldn't copy");
  });
});

describe('ReplyActions', () => {
  it('copies the raw markdown source and swaps to a check', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(<ReplyActions text={'**raw** `md`'} />);
    const button = screen.getByRole('button', { name: 'Copy reply' });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledWith('**raw** `md`');
    expect(button).toHaveAttribute('data-state', 'copied');
  });

  it('marks the latest reply so its row stays visible', () => {
    const { container, rerender } = render(<ReplyActions text="a" />);
    expect(container.firstElementChild).not.toHaveClass('reply-actions-latest');
    rerender(<ReplyActions text="a" latest />);
    expect(container.firstElementChild).toHaveClass('reply-actions-latest');
  });
});
