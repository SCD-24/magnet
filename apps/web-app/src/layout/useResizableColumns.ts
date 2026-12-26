import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MIN,
  RAIL_WIDTH_DEFAULT,
  RAIL_WIDTH_MIN,
  SETTINGS_CONTENT_MIN,
  SETTINGS_SIDEBAR_DEFAULT,
  SETTINGS_SIDEBAR_MAX,
  SETTINGS_SIDEBAR_MIN,
  clampChatColumns,
  clampSidebarColumn,
  loadColumnWidths,
  saveColumnWidths,
  type StoredColumnWidths,
} from './columnWidths';

const SETTINGS_SCOPE = 'settings';

function useContainerWidth(ref: RefObject<HTMLDivElement | null>, active: boolean): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const node = ref.current;
    const measure = (): void => {
      const next = node?.clientWidth || window.innerWidth || 0;
      setWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    window.addEventListener('resize', measure);
    if (typeof ResizeObserver === 'undefined' || !node) {
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [ref, active]);
  return width;
}

function usePersistedWidths(scope: string) {
  const [stored, setStored] = useState<StoredColumnWidths>(() => loadColumnWidths(scope));
  useEffect(() => {
    setStored(loadColumnWidths(scope));
  }, [scope]);

  const update = useCallback(
    (patch: StoredColumnWidths) => {
      setStored((prev) => {
        const next: StoredColumnWidths = { ...prev, ...patch };
        saveColumnWidths(scope, next);
        return next;
      });
    },
    [scope],
  );
  return { stored, update };
}

export function useChatColumns(args: { scope: string; panelOpen: boolean; active: boolean }) {
  const { scope, panelOpen, active } = args;
  const containerRef = useRef<HTMLDivElement>(null);
  const containerWidth = useContainerWidth(containerRef, active);
  const { stored, update } = usePersistedWidths(scope);
  const [resizing, setResizing] = useState(false);

  const bounds = clampChatColumns({
    rail: stored.rail ?? RAIL_WIDTH_DEFAULT,
    panel: stored.panel ?? PANEL_WIDTH_DEFAULT,
    panelOpen,
    containerWidth,
  });

  const setRail = useCallback((rail: number) => update({ rail }), [update]);
  const resetRail = useCallback(() => update({ rail: undefined }), [update]);
  const setPanel = useCallback((panel: number) => update({ panel }), [update]);
  const resetPanel = useCallback(() => update({ panel: undefined }), [update]);

  let style: CSSProperties | undefined;
  if (active && (stored.rail !== undefined || stored.panel !== undefined)) {
    const vars: Record<string, string> = {};
    if (stored.rail !== undefined || bounds.rail !== RAIL_WIDTH_DEFAULT) {
      vars['--rail-width'] = `${String(bounds.rail)}px`;
    }
    if (stored.panel !== undefined || bounds.panel !== PANEL_WIDTH_DEFAULT) {
      vars['--agent-panel-width'] = `${String(bounds.panel)}px`;
    }
    if (Object.keys(vars).length > 0) style = vars as CSSProperties;
  }

  return {
    containerRef,
    resizing,
    setResizing,
    style,
    rail: {
      value: bounds.rail,
      min: RAIL_WIDTH_MIN,
      max: bounds.railMax,
      onChange: setRail,
      onReset: resetRail,
    },
    panel: {
      value: bounds.panel,
      min: PANEL_WIDTH_MIN,
      max: bounds.panelMax,
      onChange: setPanel,
      onReset: resetPanel,
    },
  };
}

export function useSettingsSidebarColumn(active: boolean) {
  const containerRef = useRef<HTMLDivElement>(null);
  const containerWidth = useContainerWidth(containerRef, active);
  const { stored, update } = usePersistedWidths(SETTINGS_SCOPE);
  const [resizing, setResizing] = useState(false);

  const { width, max } = clampSidebarColumn({
    width: stored.settingsSidebar ?? SETTINGS_SIDEBAR_DEFAULT,
    min: SETTINGS_SIDEBAR_MIN,
    max: SETTINGS_SIDEBAR_MAX,
    minContent: SETTINGS_CONTENT_MIN,
    containerWidth,
  });

  const setWidth = useCallback((settingsSidebar: number) => update({ settingsSidebar }), [update]);
  const resetWidth = useCallback(() => update({ settingsSidebar: undefined }), [update]);

  const style: CSSProperties | undefined =
    active && stored.settingsSidebar !== undefined
      ? ({ '--settings-sidebar-width': `${String(width)}px` } as CSSProperties)
      : undefined;

  return {
    containerRef,
    resizing,
    setResizing,
    style,
    sidebar: {
      value: width,
      min: SETTINGS_SIDEBAR_MIN,
      max,
      onChange: setWidth,
      onReset: resetWidth,
    },
  };
}
