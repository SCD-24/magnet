import type { Agent } from '../api';
import type { AgentLifecycle } from './agentLifecycle';
import type { RailDrawer as RailDrawerState } from './useRailDrawer';
import type { useAgentPanel } from './useAgentPanel';
import type { useRailState } from './useRailState';

export interface RailControls {
  panel: ReturnType<typeof useAgentPanel>;
  drawer: RailDrawerState;
}

export interface RailMenuArgs {
  agent: Agent;
  select: (id: string) => void;
  visible: Agent[];
  rail: ReturnType<typeof useRailState>;
  lifecycle?: AgentLifecycle;
}

export function pickingSelection<T extends { select: (id: string) => void }>(
  selection: T,
  dismiss: (id: string) => void,
): T {
  const select = (id: string): void => {
    dismiss(id);
    selection.select(id);
  };
  return { ...selection, select };
}

export function lifecycleHandlers(lifecycle: AgentLifecycle | undefined, drawer: RailDrawerState) {
  if (!lifecycle) return {};
  const askAfterDrawer =
    (ask: (id: string) => void) =>
    (id: string): void => {
      if (drawer.open) drawer.release();
      ask(id);
    };
  return {
    onArchive: lifecycle.archive,
    onUnarchive: lifecycle.unarchive,
    onRename: askAfterDrawer(lifecycle.askRename),
    onDelete: askAfterDrawer(lifecycle.askDelete),
  };
}

export function railActions(
  { agent, select, visible, rail, lifecycle }: RailMenuArgs,
  { panel, drawer }: RailControls,
) {
  return {
    ...lifecycleHandlers(lifecycle, drawer),
    onMarkRead: rail.markRead,
    onOpenDetails: (id: string, opener: HTMLElement): void => {
      select(id);
      const from = drawer.release();
      if (!panel.open) panel.toggle(from ?? opener);
    },
    onEditProfile: (id: string, opener: HTMLElement): void => {
      select(id);
      const from = drawer.release();
      panel.show(from ?? opener, 'profile');
    },
    onUnhide: rail.unhide,
    onHide: (id: string): void => {
      const other = visible.find((a) => a.id !== id);
      if (id === agent.id && other) select(other.id);
      rail.hide(id);
    },
  };
}
