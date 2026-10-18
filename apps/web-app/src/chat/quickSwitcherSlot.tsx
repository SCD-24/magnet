import { useEffect, type ReactNode } from 'react';
import type { Agent } from '../api';
import { MOBILE_QUERY } from './breakpoints';
import { QuickSwitcher } from './QuickSwitcher';
import { useMediaQuery } from './useMediaQuery';
import { useQuickSwitcher } from './useQuickSwitcher';
import type { RailDrawer } from './useRailDrawer';
import type { RailState } from './useRailState';
import type { RoomsControl } from './roomsControl';
import type { WorkingStatus } from './WorkingStatus';

const DEFAULT_SCOPE = 'default';

/** Inputs of {@link useQuickSwitcherControl}. */
export interface QuickSwitcherControlArgs {
  /** The chat view props the switcher reads. */
  props: { agents: Agent[]; storageScope?: string; onNewAgent?: () => void };
  selection: { agent: Agent; select: (id: string) => void };
  rooms: Pick<RoomsControl, 'list' | 'roomId' | 'selectRoom'>;
  rail: Pick<RailState, 'hiddenIds' | 'unreadIds' | 'unhide' | 'markRead'>;
  working: Record<string, WorkingStatus>;
  drawer: RailDrawer;
}

/** What ChatView needs from the quick switcher: the rail trigger and the dialog element. */
export interface QuickSwitcherControl {
  /** Opens the switcher; closes the phone drawer first. */
  onJumpTo: () => void;
  jumpOpen: boolean;
  /** The dialog while open, else null. */
  node: ReactNode;
}

/**
 * Quick switcher state plus its wiring to the chat selection, rail flags and phone drawer.
 * @param args - the lists to search and the selection callbacks.
 * @returns the rail trigger props and the dialog element.
 */
export function useQuickSwitcherControl(args: QuickSwitcherControlArgs): QuickSwitcherControl {
  const { props, drawer } = args;
  const switcher = useQuickSwitcher({ scope: props.storageScope ?? DEFAULT_SCOPE });
  const mobile = useMediaQuery(MOBILE_QUERY);
  const { open, show } = switcher;
  useEffect(() => {
    if (open && drawer.open) drawer.release();
  }, [open, drawer]);
  const onJumpTo = (): void => {
    drawer.release()?.focus();
    show();
  };
  const node = open ? <SwitcherDialog {...args} switcher={switcher} mobile={mobile} /> : null;
  return { onJumpTo, jumpOpen: open, node };
}

interface DialogProps extends QuickSwitcherControlArgs {
  switcher: ReturnType<typeof useQuickSwitcher>;
  mobile: boolean;
}

function useChooseAgent({ selection, rail, drawer }: DialogProps): (id: string) => void {
  return (id) => {
    selection.select(id);
    rail.markRead(id);
    if (drawer.open) drawer.close();
  };
}

function SwitcherDialog(props: DialogProps) {
  const { switcher, rooms, rail, working, mobile } = props;
  const chooseAgent = useChooseAgent(props);
  return (
    <QuickSwitcher
      agents={props.props.agents}
      rooms={rooms.list.rooms}
      unreadIds={rail.unreadIds}
      hiddenIds={rail.hiddenIds}
      working={working}
      currentId={rooms.roomId ?? props.selection.agent.id}
      recents={switcher.recents}
      mobile={mobile}
      onChooseAgent={chooseAgent}
      onChooseRoom={rooms.selectRoom}
      onUnhide={rail.unhide}
      onNewAgent={() => props.props.onNewAgent?.()}
      onPushRecent={switcher.pushRecent}
      onClose={switcher.hide}
    />
  );
}
