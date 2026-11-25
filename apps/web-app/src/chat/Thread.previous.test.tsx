import { fireEvent, render, screen } from '@testing-library/react';
import type { Turn } from './chatState';
import { Thread, type ThreadProps } from './Thread';
import type { PreviousPages } from './useThreadHistory';

const AGENTS = [{ id: 'A1', handle: 'atlas', status: 'active' }];
const reply = (id: string): Turn => ({ id, role: 'agent', text: `reply ${id}`, agentId: 'A1' });

const load = jest.fn();
const pages = (over: Partial<PreviousPages> = {}): PreviousPages => ({
  hasPrevious: true,
  status: 'idle',
  load,
  ...over,
});

function thread(props: Partial<ThreadProps> = {}) {
  return <Thread turns={[reply('b')]} agents={AGENTS} previous={pages()} {...props} />;
}

const loadButton = (name = 'Load previous messages') => screen.queryByRole('button', { name });
const history = () => screen.getByRole('region', { name: 'Chat history' });
const live = () => history().querySelector('[aria-live="polite"]');

beforeEach(() => load.mockReset());

describe('Thread: Load previous', () => {
  it.each([
    ['a 1:1 chat', {}],
    ['a room', { agentPending: [] }],
  ])('offers a button above the messages of %s that loads the older page', (_, props) => {
    render(thread(props));
    const button = screen.getByRole('button', { name: 'Load previous messages' });
    const list = screen.getByRole('list', { name: 'Conversation' });
    expect(button.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button).toHaveAttribute('type', 'button');
    fireEvent.click(button);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('is absent at the start of the thread, while loading the window and without paging', () => {
    const { rerender } = render(thread({ previous: pages({ hasPrevious: false }) }));
    expect(loadButton()).toBeNull();
    rerender(thread({ status: 'loading' }));
    expect(loadButton()).toBeNull();
    rerender(thread({ previous: undefined }));
    expect(loadButton()).toBeNull();
  });

  it('stays above the empty state while older history exists', () => {
    render(thread({ turns: [], empty: <p>Say hi</p> }));
    expect(screen.getByText('Say hi')).toBeInTheDocument();
    expect(loadButton()).toBeInTheDocument();
  });

  it('is busy but still focusable while loading', () => {
    render(thread({ previous: pages({ status: 'loading' }) }));
    const button = screen.getByRole('button', { name: 'Loading previous messages…' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
  });

  it('shows the failure inline with Retry on the same button, keeping the messages', () => {
    const { rerender } = render(thread({ previous: pages({ status: 'loading' }) }));
    const button = screen.getByRole('button', { name: 'Loading previous messages…' });
    button.focus();
    rerender(thread({ previous: pages({ status: 'error' }) }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load previous messages.');
    expect(screen.getByText('reply b')).toBeInTheDocument();
    expect(loadButton('Retry')).toBe(button);
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('moves focus to the history when the focused button goes', () => {
    const { rerender } = render(thread());
    screen.getByRole('button', { name: 'Load previous messages' }).focus();
    rerender(thread({ previous: pages({ hasPrevious: false }) }));
    expect(history()).toHaveFocus();
  });

  it('leaves focus alone when the button did not have it', () => {
    const { rerender } = render(thread());
    rerender(thread({ previous: pages({ hasPrevious: false }) }));
    expect(document.body).toHaveFocus();
  });

  it('announces nothing for older messages that fill an empty thread', () => {
    const room = { agentPending: [] };
    const { rerender } = render(thread({ ...room, turns: [] }));
    rerender(thread({ ...room, turns: [], previous: pages({ status: 'loading' }) }));
    rerender(thread({ ...room, turns: [reply('a')], previous: pages() }));
    expect(live()).toBeEmptyDOMElement();
    rerender(thread({ ...room, turns: [reply('a'), reply('c')], previous: pages() }));
    expect(live()).toHaveTextContent('@atlas replied.');
  });

  describe('scroll anchoring', () => {
    const ROW_PX = 100;
    const CONTENT_PX = 2000;

    // Every list item is one row tall, laid out in order and moved by the scroller's offset.
    beforeEach(() => {
      let offset = 0;
      // A tall thread, so a view near the top is not pinned to the bottom.
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: () => CONTENT_PX,
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get: () => offset,
        set: (value: number) => {
          offset = value;
        },
      });
      jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        const rows = [...document.querySelectorAll('.thread-list > li')];
        const index = rows.indexOf(this);
        const scrolled = document.querySelector('.thread')?.scrollTop ?? 0;
        const top = index < 0 ? 0 : index * ROW_PX - scrolled;
        return { top, bottom: top + ROW_PX } as DOMRect;
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollTop');
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
    });

    it('keeps the viewport on the same message when older ones are prepended', () => {
      const turns = [reply('c'), reply('d')];
      const { rerender } = render(thread({ turns }));
      history().scrollTop = 30;
      fireEvent.scroll(history());
      rerender(thread({ turns, previous: pages({ status: 'loading' }) }));
      const older = [reply('a'), reply('b'), ...turns, reply('e')];
      rerender(thread({ turns: older, previous: pages({ hasPrevious: false }) }));
      expect(history().scrollTop).toBe(30 + 2 * ROW_PX);
    });

    it('leaves the offset alone for a live message with no older load', () => {
      const { rerender } = render(thread());
      history().scrollTop = 0;
      fireEvent.scroll(history());
      rerender(thread({ turns: [reply('a'), reply('b')] }));
      expect(history().scrollTop).toBe(0);
    });
  });
});
