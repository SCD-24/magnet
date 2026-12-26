export const RAIL_WIDTH_DEFAULT = 248;
export const RAIL_WIDTH_MIN = 180;
export const RAIL_WIDTH_MAX = 480;

export const PANEL_WIDTH_DEFAULT = 360;
export const PANEL_WIDTH_MIN = 280;
export const PANEL_WIDTH_MAX = 720;

export const CHAT_MIN_WIDTH = 320;

export const SETTINGS_SIDEBAR_DEFAULT = 220;
export const SETTINGS_SIDEBAR_MIN = 180;
export const SETTINGS_SIDEBAR_MAX = 380;
export const SETTINGS_CONTENT_MIN = 360;

export const COLUMN_WIDTH_KEY_PREFIX = 'magnet.columns.';

export interface StoredColumnWidths {
  rail?: number;
  panel?: number;
  settingsSidebar?: number;
}

export interface ChatColumnBounds {
  rail: number;
  panel: number;
  railMax: number;
  panelMax: number;
}

export function clampWidth(value: number, min: number, max: number): number {
  const ceiling = Math.max(min, max);
  return Math.min(ceiling, Math.max(min, Math.round(value)));
}

export function clampChatColumns(args: {
  rail: number;
  panel: number;
  panelOpen: boolean;
  containerWidth: number;
}): ChatColumnBounds {
  const { panelOpen, containerWidth } = args;
  const available =
    containerWidth > 0 ? Math.max(0, containerWidth - CHAT_MIN_WIDTH) : Number.POSITIVE_INFINITY;
  if (!panelOpen) {
    const railMax = Math.max(RAIL_WIDTH_MIN, Math.min(RAIL_WIDTH_MAX, available));
    return {
      rail: clampWidth(args.rail, RAIL_WIDTH_MIN, railMax),
      panel: clampWidth(args.panel, PANEL_WIDTH_MIN, PANEL_WIDTH_MAX),
      railMax,
      panelMax: PANEL_WIDTH_MAX,
    };
  }
  let rail = clampWidth(args.rail, RAIL_WIDTH_MIN, RAIL_WIDTH_MAX);
  let panel = clampWidth(args.panel, PANEL_WIDTH_MIN, PANEL_WIDTH_MAX);
  if (Number.isFinite(available) && rail + panel > available) {
    const excess = rail + panel - available;
    const panelShrink = Math.min(excess, panel - PANEL_WIDTH_MIN);
    panel -= panelShrink;
    const remaining = excess - panelShrink;
    if (remaining > 0) rail = Math.max(RAIL_WIDTH_MIN, rail - remaining);
  }
  const railMax = Math.max(RAIL_WIDTH_MIN, Math.min(RAIL_WIDTH_MAX, available - PANEL_WIDTH_MIN));
  const panelMax = Math.max(PANEL_WIDTH_MIN, Math.min(PANEL_WIDTH_MAX, available - rail));
  return { rail: Math.round(rail), panel: Math.round(panel), railMax, panelMax };
}

export function clampSidebarColumn(args: {
  width: number;
  min: number;
  max: number;
  minContent: number;
  containerWidth: number;
}): { width: number; max: number } {
  const { min, max, minContent, containerWidth } = args;
  const ceiling =
    containerWidth > 0 ? Math.max(min, Math.min(max, containerWidth - minContent)) : max;
  return { width: clampWidth(args.width, min, ceiling), max: ceiling };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function columnWidthsKey(scope: string): string {
  return `${COLUMN_WIDTH_KEY_PREFIX}${scope}`;
}

export function loadColumnWidths(scope: string): StoredColumnWidths {
  try {
    const raw = window.localStorage.getItem(columnWidthsKey(scope));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    return {
      rail: finiteNumber(record.rail),
      panel: finiteNumber(record.panel),
      settingsSidebar: finiteNumber(record.settingsSidebar),
    };
  } catch {
    return {};
  }
}

export function saveColumnWidths(scope: string, widths: StoredColumnWidths): void {
  try {
    const next: StoredColumnWidths = {};
    if (widths.rail !== undefined) next.rail = Math.round(widths.rail);
    if (widths.panel !== undefined) next.panel = Math.round(widths.panel);
    if (widths.settingsSidebar !== undefined) {
      next.settingsSidebar = Math.round(widths.settingsSidebar);
    }
    if (Object.keys(next).length === 0) {
      window.localStorage.removeItem(columnWidthsKey(scope));
      return;
    }
    window.localStorage.setItem(columnWidthsKey(scope), JSON.stringify(next));
  } catch {
    return;
  }
}
