import { act, renderHook } from '@testing-library/react';
import { REVIEW_CHANGED_EVENT, REVIEW_POLL_MS, useReviewCount } from './useReviewCount';

let visibility: DocumentVisibilityState = 'visible';

function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

/** Renders the hook with one client object, as the app passes a stable one. */
const renderHookWith = (api: { summary: jest.Mock }) => renderHook(() => useReviewCount(api));

/** Lets the resolved summary promises settle under fake timers. */
const flush = () => act(async () => undefined);

beforeAll(() => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
});

beforeEach(() => {
  jest.useFakeTimers();
  visibility = 'visible';
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useReviewCount', () => {
  it('reads the count at once and again every 30 s', async () => {
    const summary = jest
      .fn()
      .mockResolvedValueOnce({ pending_count: 2 })
      .mockResolvedValue({ pending_count: 5 });
    const { result, unmount } = renderHookWith({ summary });
    await flush();
    expect(result.current).toBe(2);
    await act(async () => jest.advanceTimersByTime(REVIEW_POLL_MS));
    expect(summary).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(5);
    unmount();
    jest.advanceTimersByTime(REVIEW_POLL_MS);
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it('stops while the tab is hidden and reads again when it shows', async () => {
    const summary = jest.fn().mockResolvedValue({ pending_count: 1 });
    renderHookWith({ summary });
    await flush();
    act(() => setVisibility('hidden'));
    jest.advanceTimersByTime(REVIEW_POLL_MS * 3);
    expect(summary).toHaveBeenCalledTimes(1);
    act(() => setVisibility('visible'));
    await flush();
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it('keeps the last count and logs nothing when a read fails', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const summary = jest
      .fn()
      .mockResolvedValueOnce({ pending_count: 3 })
      .mockRejectedValue(new Error('offline'));
    const { result } = renderHookWith({ summary });
    await flush();
    await act(async () => jest.advanceTimersByTime(REVIEW_POLL_MS));
    expect(result.current).toBe(3);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('reads again at once on the review-changed event and stops listening on unmount', async () => {
    const summary = jest
      .fn()
      .mockResolvedValueOnce({ pending_count: 2 })
      .mockResolvedValue({ pending_count: 1 });
    const { result, unmount } = renderHookWith({ summary });
    await flush();
    await act(async () => window.dispatchEvent(new Event(REVIEW_CHANGED_EVENT)));
    expect(summary).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(1);
    unmount();
    window.dispatchEvent(new Event(REVIEW_CHANGED_EVENT));
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it('reads nothing without a client', () => {
    const { result } = renderHook(() => useReviewCount(undefined));
    expect(result.current).toBe(0);
  });
});
