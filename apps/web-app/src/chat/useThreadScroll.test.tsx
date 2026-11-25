import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  newMessagesLabel,
  PIN_THRESHOLD_PX,
  useThreadScroll,
  type ScrollEntry,
  type ThreadScrollInput,
} from './useThreadScroll';

const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 };
const scrollTo = jest.fn();

function defineMetric(name: keyof typeof metrics): void {
  Object.defineProperty(HTMLElement.prototype, name, {
    configurable: true,
    get: () => metrics[name],
    set: (value: number) => {
      metrics[name] = value;
    },
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  Object.assign(metrics, { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 });
  scrollTo.mockReset();
  defineMetric('scrollTop');
  defineMetric('scrollHeight');
  defineMetric('clientHeight');
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: scrollTo,
  });
});

afterEach(() => {
  jest.useRealTimers();
  for (const name of ['scrollTop', 'scrollHeight', 'clientHeight', 'scrollTo']) {
    Reflect.deleteProperty(HTMLElement.prototype, name);
  }
  Reflect.deleteProperty(window, 'matchMedia');
});

const entry = (key: string, extra: Partial<ScrollEntry> = {}): ScrollEntry => ({
  key,
  counts: true,
  own: false,
  ...extra,
});

function Harness(props: ThreadScrollInput) {
  const scroll = useThreadScroll(props);
  return (
    <section className="conversation">
      <div ref={scroll.ref} onScroll={scroll.onScroll} data-testid="scroller" />
      <output data-testid="unread">{scroll.unread}</output>
      <output data-testid="far">{String(scroll.far)}</output>
      <output data-testid="announcement">{scroll.announcement}</output>
      <button type="button" onClick={scroll.jump}>
        jump
      </button>
      <textarea aria-label="Message" />
    </section>
  );
}

const BASE: ThreadScrollInput = { ready: true, hold: false, entries: [entry('a')], tail: '' };

function scrollTo_(top: number): void {
  metrics.scrollTop = top;
  fireEvent.scroll(screen.getByTestId('scroller'));
}

const unread = (): string => screen.getByTestId('unread').textContent;
const bottom = metrics.scrollHeight - metrics.clientHeight;

function lastScroll(): { top: number; behavior: string } {
  return scrollTo.mock.calls[scrollTo.mock.calls.length - 1][0] as never;
}

describe('useThreadScroll', () => {
  it('exports a 48px pin threshold', () => {
    expect(PIN_THRESHOLD_PX).toBe(48);
  });

  it('opens at the latest message without animation', () => {
    render(<Harness {...BASE} />);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(lastScroll()).toEqual({ top: 2000, behavior: 'auto' });
  });

  it('does not scroll while the history is not ready, then opens once it is', () => {
    const { rerender } = render(<Harness {...BASE} ready={false} />);
    expect(scrollTo).not.toHaveBeenCalled();
    rerender(<Harness {...BASE} ready />);
    expect(lastScroll().behavior).toBe('auto');
  });

  it('leaves a deep-linked thread where it is', () => {
    render(<Harness {...BASE} hold />);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('opens at the latest message again when the thread changes', () => {
    const { rerender } = render(<Harness {...BASE} threadKey="one" />);
    scrollTo.mockClear();
    rerender(<Harness {...BASE} threadKey="two" entries={[entry('b')]} />);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(unread()).toBe('0');
  });

  describe('pinned', () => {
    it('follows a new entry smoothly', () => {
      const { rerender } = render(<Harness {...BASE} />);
      scrollTo.mockClear();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      expect(lastScroll()).toEqual({ top: 2000, behavior: 'smooth' });
      expect(unread()).toBe('0');
    });

    it('counts as pinned exactly at the threshold and not beyond it', () => {
      const { rerender } = render(<Harness {...BASE} />);
      scrollTo_(bottom - PIN_THRESHOLD_PX);
      scrollTo.mockClear();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      expect(scrollTo).toHaveBeenCalledTimes(1);

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      scrollTo_(bottom - PIN_THRESHOLD_PX - 1);
      scrollTo.mockClear();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b'), entry('c')]} />);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(unread()).toBe('1');
    });

    it('follows the typing row appearing', () => {
      const { rerender } = render(<Harness {...BASE} />);
      scrollTo.mockClear();
      rerender(<Harness {...BASE} tail="thinking" />);
      expect(lastScroll().behavior).toBe('smooth');
    });
  });

  describe('scrolled up', () => {
    function scrolledUp() {
      const view = render(<Harness {...BASE} />);
      scrollTo_(100);
      scrollTo.mockClear();
      return view;
    }

    it('holds position and counts replies, approvals and cards', () => {
      const { rerender } = scrolledUp();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b'), entry('approval:1')]} />);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(unread()).toBe('2');
    });

    it('does not count notes, own turns or the typing row', () => {
      const { rerender } = scrolledUp();
      rerender(
        <Harness {...BASE} tail="thinking" entries={[entry('a'), entry('n', { counts: false })]} />,
      );
      expect(unread()).toBe('0');
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('does not count an entry it already knows', () => {
      const { rerender } = scrolledUp();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      expect(unread()).toBe('1');
    });

    it('scrolls to the bottom for the user’s own send', () => {
      const { rerender } = scrolledUp();
      rerender(
        <Harness {...BASE} entries={[entry('a'), entry('u', { counts: false, own: true })]} />,
      );
      expect(lastScroll().behavior).toBe('smooth');
      expect(unread()).toBe('0');
    });

    it('clears the count when scrolled back to the bottom by hand', () => {
      const { rerender } = scrolledUp();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      expect(unread()).toBe('1');
      scrollTo_(bottom - 10);
      expect(unread()).toBe('0');
    });

    it('jumps to the latest, clears the count and focuses the composer', () => {
      const { rerender } = scrolledUp();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      fireEvent.click(screen.getByRole('button', { name: 'jump' }));
      expect(lastScroll()).toEqual({ top: 2000, behavior: 'smooth' });
      expect(unread()).toBe('0');
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
    });

    it('reports far only beyond one container height from the bottom', () => {
      render(<Harness {...BASE} />);
      scrollTo_(bottom - metrics.clientHeight);
      expect(screen.getByTestId('far')).toHaveTextContent('false');
      scrollTo_(bottom - metrics.clientHeight - 1);
      expect(screen.getByTestId('far')).toHaveTextContent('true');
    });
  });

  describe('announcement', () => {
    it('announces the batch once after a second, not before', () => {
      const { rerender } = render(<Harness {...BASE} />);
      scrollTo_(100);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b'), entry('c')]} />);
      expect(screen.getByTestId('announcement')).toBeEmptyDOMElement();
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(screen.getByTestId('announcement')).toHaveTextContent('2 new messages');
    });

    it('announces nothing while pinned', () => {
      const { rerender } = render(<Harness {...BASE} />);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      expect(screen.getByTestId('announcement')).toBeEmptyDOMElement();
    });
  });

  describe('while older history loads', () => {
    const own = entry('u', { counts: false, own: true });

    function loadingOlder(entries: ScrollEntry[], top = 100) {
      const view = render(<Harness {...BASE} entries={entries} />);
      scrollTo_(top);
      view.rerender(<Harness {...BASE} entries={entries} olderLoading />);
      scrollTo.mockClear();
      return view;
    }

    it('ignores entries that appear above the known ones, own turns included', () => {
      const { rerender } = loadingOlder([entry('b')]);
      rerender(<Harness {...BASE} entries={[own, entry('a'), entry('b')]} />);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(unread()).toBe('0');
    });

    it('still counts a live entry that arrives in the same render', () => {
      const { rerender } = loadingOlder([entry('b')]);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b'), entry('c')]} />);
      expect(unread()).toBe('1');
    });

    it('keeps following a live entry while pinned', () => {
      const { rerender } = loadingOlder([entry('b')], bottom);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b'), entry('c')]} />);
      expect(lastScroll().behavior).toBe('smooth');
    });

    it('counts a new approval card but not an older entry placed before a card', () => {
      const card = entry('approval:1', { card: true });
      const next = entry('approval:2', { card: true });
      const { rerender } = loadingOlder([entry('b'), card]);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b'), card, next]} />);
      expect(unread()).toBe('1');
    });

    it('knows an entry by any id it holds, such as a chain given an older first message', () => {
      const { rerender } = loadingOlder([entry('reply')]);
      rerender(<Harness {...BASE} entries={[entry('root', { also: ['reply'] })]} />);
      expect(unread()).toBe('0');
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('lands at the bottom when nothing was shown before and the view is pinned', () => {
      const view = render(<Harness {...BASE} entries={[]} olderLoading />);
      scrollTo_(bottom);
      scrollTo.mockClear();
      view.rerender(<Harness {...BASE} entries={[entry('a')]} />);
      expect(lastScroll().behavior).toBe('auto');
    });

    it('counts again once the older page has landed', () => {
      const { rerender } = loadingOlder([entry('b')]);
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      rerender(<Harness {...BASE} entries={[entry('z'), entry('a'), entry('b')]} />);
      expect(unread()).toBe('1');
    });
  });

  describe('reduced motion', () => {
    it('scrolls with behavior auto', () => {
      window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as never;
      const { rerender } = render(<Harness {...BASE} />);
      scrollTo.mockClear();
      rerender(<Harness {...BASE} entries={[entry('a'), entry('b')]} />);
      expect(lastScroll().behavior).toBe('auto');
      fireEvent.click(screen.getByRole('button', { name: 'jump' }));
      expect(lastScroll().behavior).toBe('auto');
    });
  });

  it('labels the count', () => {
    expect(newMessagesLabel(1)).toBe('1 new message');
    expect(newMessagesLabel(3)).toBe('3 new messages');
  });
});
