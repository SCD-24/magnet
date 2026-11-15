import { act, renderHook, waitFor } from '@testing-library/react';
import { HIGHLIGHT_MS, useRowHighlight } from './useRowHighlight';

afterEach(() => {
  document.body.innerHTML = '';
  jest.useRealTimers();
});

function addRow(id: string): HTMLElement {
  const element = document.createElement('section');
  element.id = id;
  element.scrollIntoView = jest.fn();
  document.body.appendChild(element);
  return element;
}

describe('useRowHighlight', () => {
  it('reveals a row that is already rendered', () => {
    const row = addRow('web-search');
    renderHook(() => useRowHighlight('web-search'));
    expect(row).toHaveAttribute('data-highlighted');
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
  });

  it('reveals a row that renders after its data loads', async () => {
    renderHook(() => useRowHighlight('web-search'));
    const row = addRow('web-search');
    await waitFor(() => expect(row).toHaveAttribute('data-highlighted'));
    expect(row.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('drops the highlight after a while and on unmount', () => {
    jest.useFakeTimers();
    const row = addRow('web-search');
    const { unmount } = renderHook(() => useRowHighlight('web-search'));
    act(() => jest.advanceTimersByTime(HIGHLIGHT_MS));
    expect(row).not.toHaveAttribute('data-highlighted');
    unmount();
    expect(row).not.toHaveAttribute('data-highlighted');
  });

  it('stops watching once unmounted', async () => {
    const { unmount } = renderHook(() => useRowHighlight('web-search'));
    unmount();
    const row = addRow('web-search');
    await Promise.resolve();
    expect(row).not.toHaveAttribute('data-highlighted');
  });
});

describe('useRowHighlight layout shifts', () => {
  it('re-centers the row when content loads above it', async () => {
    const row = addRow('decisions');
    renderHook(() => useRowHighlight('decisions'));
    document.body.prepend(document.createElement('div'));
    await waitFor(() => expect(row.scrollIntoView).toHaveBeenCalledTimes(2));
  });

  it('stops re-centering once the highlight ends', async () => {
    jest.useFakeTimers();
    const row = addRow('decisions');
    renderHook(() => useRowHighlight('decisions'));
    act(() => jest.advanceTimersByTime(HIGHLIGHT_MS));
    document.body.prepend(document.createElement('div'));
    await Promise.resolve();
    expect(row.scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
