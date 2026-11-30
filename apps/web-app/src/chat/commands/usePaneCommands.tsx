import type { Room } from '@magnet/api-contract';
import { useState } from 'react';
import type { Agent, Api } from '../../api';
import { useSettingsOpener } from '../../settingsOpener';
import type { Turn } from '../chatTypes';
import { useCommandRegistry } from './allCommands';
import { CommandAnnouncer } from './CommandNotices';
import {
  lastAgentReplyOf,
  sharedContext,
  type PaneInput,
  type PaneLinks,
  type SharedContext,
} from './paneContext';
import {
  RoutineDialogHost,
  type RoutineDialogHostProps,
  type RoutineRequest,
} from './RoutineDialogHost';
import { useSignOut } from './signOutContext';
import type { CommandContext, Surface } from './types';
import { useCommandHost, type CommandHost } from './useCommandHost';

/** The slice of a pane's chat that commands read. */
interface PaneChat {
  threadId?: string;
  state: { pending: readonly string[]; turns: readonly Turn[] };
  /** Posts a side question to the thread. */
  sendSide?: PaneInput['sendSide'];
}

/** What both panes give their commands. */
export interface PaneCommandArgs {
  agents: readonly Agent[];
  api: Api;
  onUnauthorized: () => void;
  links: PaneLinks;
  chat: PaneChat;
  /** Takes the thread state a command read or saved. */
  onThreadState?: PaneInput['onThreadState'];
}

/** A pane's commands: the host the composer and thread use, and the dialog a command opened. */
export interface PaneCommands {
  host: CommandHost;
  routineDialog: RoutineDialogHostProps;
}

type Finish = (shared: SharedContext) => CommandContext;
type Placement = Pick<PaneInput, 'panelAgentId' | 'inRoom'>;

/** The pane's part of the context, with the app's Settings opener and sign-out. */
function usePaneInput(args: PaneCommandArgs, at: Placement, open: (r: RoutineRequest) => void) {
  const openSettingsAt = useSettingsOpener();
  const signOut = useSignOut();
  const { agents, api, links, chat } = args;
  const input: PaneInput = {
    ...at,
    agents,
    api,
    links,
    openSettingsAt,
    signOut,
    pendingTaskIds: chat.state.pending,
    lastAgentReply: () => lastAgentReplyOf(chat.state.turns),
    openRoutineDialog: (agentId, notify) => open({ agentId, notify }),
    sendSide: chat.sendSide,
    onThreadState: args.onThreadState,
  };
  return input;
}

function usePane(surface: Surface, args: PaneCommandArgs, finish: Finish, at: Placement) {
  const registry = useCommandRegistry();
  const [routine, setRoutine] = useState<RoutineRequest | null>(null);
  const input = usePaneInput(args, at, setRoutine);
  const context = (bound: Parameters<typeof sharedContext>[1]) =>
    finish(sharedContext(input, bound));
  const host = useCommandHost({ surface, registry, threadId: args.chat.threadId, context });
  const { api, onUnauthorized } = args;
  const onClose = (): void => setRoutine(null);
  return { host, routineDialog: { request: routine, api, onUnauthorized, onClose } };
}

/**
 * The commands of a 1:1 chat: their context is this agent's.
 * @param args - the pane's agents, client, links and chat, and the agent.
 * @returns the pane's commands.
 */
export function useChatCommands(args: PaneCommandArgs & { agent: Agent }): PaneCommands {
  const { agent } = args;
  const finish: Finish = (shared) => ({ ...shared, surface: 'chat', agent });
  return usePane('chat', args, finish, { panelAgentId: agent.id, inRoom: false });
}

/** What a room adds to its commands' context. */
export interface RoomCommandArgs extends PaneCommandArgs {
  room: Room;
  members: readonly Agent[];
  onRoomChange: (room: Room) => void;
}

/**
 * The commands of a room: their context is the room's and its members'.
 * @param args - the pane's agents, client, links and chat, and the room.
 * @returns the pane's commands.
 */
export function useRoomCommands(args: RoomCommandArgs): PaneCommands {
  const { room, members, onRoomChange } = args;
  const finish: Finish = (shared) => ({ ...shared, surface: 'room', room, members, onRoomChange });
  return usePane('room', args, finish, { inRoom: true });
}

/**
 * The parts of a pane's commands outside the thread: the live region and the New routine dialog.
 * @param props - the pane's commands.
 * @returns them.
 */
export function PaneCommandExtras({ commands }: { commands: PaneCommands }) {
  return (
    <>
      <CommandAnnouncer host={commands.host} />
      <RoutineDialogHost {...commands.routineDialog} />
    </>
  );
}
