import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { COPY_FEEDBACK_MS, CopyAnnounceContext, useCopy } from './useCopy';

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

afterEach(() => {
  jest.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('useCopy', () => {
  it('copies, reports Copied and announces it, then resets after 2s', async () => {
    jest.useFakeTimers();
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    const announce = jest.fn();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(CopyAnnounceContext.Provider, { value: announce }, children);
    const { result } = renderHook(() => useCopy(), { wrapper });
    await act(async () => result.current.copy('echo hi'));
    expect(writeText).toHaveBeenCalledWith('echo hi');
    expect(result.current.state).toBe('copied');
    expect(announce).toHaveBeenLastCalledWith('Copied');
    act(() => jest.advanceTimersByTime(COPY_FEEDBACK_MS));
    expect(result.current.state).toBe('idle');
    expect(announce).toHaveBeenLastCalledWith('');
  });

  it("reports Couldn't copy, announces it and runs the select fallback when writeText rejects", async () => {
    setClipboard(jest.fn().mockRejectedValue(new Error('denied')));
    const announce = jest.fn();
    const onFail = jest.fn();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(CopyAnnounceContext.Provider, { value: announce }, children);
    const { result } = renderHook(() => useCopy(), { wrapper });
    await act(async () => result.current.copy('x', onFail));
    expect(result.current.state).toBe('failed');
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenLastCalledWith("Couldn't copy");
  });

  it('fails cleanly when the clipboard API is unavailable', async () => {
    const { result } = renderHook(() => useCopy());
    await act(async () => result.current.copy('x'));
    expect(result.current.state).toBe('failed');
  });
});
