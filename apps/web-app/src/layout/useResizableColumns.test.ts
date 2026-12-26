import { act, renderHook } from '@testing-library/react';
import { columnWidthsKey, loadColumnWidths, saveColumnWidths } from './columnWidths';
import { useSettingsSidebarColumn } from './useResizableColumns';

const SCOPE = 'settings';

describe('useSettingsSidebarColumn', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('sets and persists the sidebar width, and clears both on reset', () => {
    const { result } = renderHook(() => useSettingsSidebarColumn(true));
    expect(result.current.style).toBeUndefined();

    act(() => result.current.sidebar.onChange(300));

    expect(result.current.style).toEqual({ '--settings-sidebar-width': '300px' });
    expect(loadColumnWidths(SCOPE).settingsSidebar).toBe(300);

    act(() => result.current.sidebar.onReset());

    expect(result.current.style).toBeUndefined();
    expect(window.localStorage.getItem(columnWidthsKey(SCOPE))).toBeNull();
  });

  it('sets no style from a stored width while inactive', () => {
    saveColumnWidths(SCOPE, { settingsSidebar: 300 });

    const { result } = renderHook(() => useSettingsSidebarColumn(false));

    expect(result.current.style).toBeUndefined();
  });
});
