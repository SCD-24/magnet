import {
  CHAT_MIN_WIDTH,
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
  RAIL_WIDTH_DEFAULT,
  RAIL_WIDTH_MAX,
  RAIL_WIDTH_MIN,
  clampChatColumns,
  clampSidebarColumn,
  columnWidthsKey,
  loadColumnWidths,
  saveColumnWidths,
} from './columnWidths';

describe('columnWidths', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('clamps rail and panel widths within min/max bounds', () => {
    const out = clampChatColumns({
      rail: 50,
      panel: 999,
      panelOpen: true,
      containerWidth: 1600,
    });
    expect(out.rail).toBe(RAIL_WIDTH_MIN);
    expect(out.panel).toBe(PANEL_WIDTH_MAX);
  });

  it('preserves the minimum center chat width when both sidebars are wide on a smaller window', () => {
    const containerWidth = 1040;
    const out = clampChatColumns({
      rail: 450,
      panel: 650,
      panelOpen: true,
      containerWidth,
    });
    expect(containerWidth - out.rail - out.panel).toBeGreaterThanOrEqual(CHAT_MIN_WIDTH);
    expect(out.rail).toBeGreaterThanOrEqual(RAIL_WIDTH_MIN);
    expect(out.panel).toBeGreaterThanOrEqual(PANEL_WIDTH_MIN);
  });

  it('lets the rail widen again by taking space from a squeezed panel', () => {
    const out = clampChatColumns({
      rail: 200,
      panel: 720,
      panelOpen: true,
      containerWidth: 1100,
    });
    expect(out).toMatchObject({ rail: 200, railMax: 480, panel: 580 });
  });

  it('allows full rail max when agent panel is closed', () => {
    const out = clampChatColumns({
      rail: RAIL_WIDTH_MAX,
      panel: PANEL_WIDTH_DEFAULT,
      panelOpen: false,
      containerWidth: 1200,
    });
    expect(out.rail).toBe(RAIL_WIDTH_MAX);
    expect(out.railMax).toBe(RAIL_WIDTH_MAX);
  });

  it('clamps settings sidebar while leaving room for settings content', () => {
    const out = clampSidebarColumn({
      width: 360,
      min: 180,
      max: 380,
      minContent: 360,
      containerWidth: 660,
    });
    expect(out.width).toBe(300);
    expect(out.max).toBe(300);
  });

  it('persists, reloads, clears, and ignores corrupt localStorage values', () => {
    saveColumnWidths('user-1', { rail: 312.6, panel: 420.2 });
    expect(loadColumnWidths('user-1')).toEqual({ rail: 313, panel: 420 });

    saveColumnWidths('user-1', {});
    expect(window.localStorage.getItem(columnWidthsKey('user-1'))).toBeNull();
    expect(loadColumnWidths('user-1')).toEqual({});

    window.localStorage.setItem(columnWidthsKey('user-1'), '{bad json');
    expect(loadColumnWidths('user-1')).toEqual({});

    window.localStorage.setItem(
      columnWidthsKey('user-1'),
      JSON.stringify({ rail: 'wide', panel: Number.NaN, settingsSidebar: 260 }),
    );
    expect(loadColumnWidths('user-1')).toEqual({
      rail: undefined,
      panel: undefined,
      settingsSidebar: 260,
    });
    expect(RAIL_WIDTH_DEFAULT).toBe(248);
  });
});
