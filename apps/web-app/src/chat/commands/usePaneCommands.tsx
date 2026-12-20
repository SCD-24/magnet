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

interface PaneChat {
  threadId?: string;
  state: { pending: readonly string[]; turns: readonly Turn[] };
  sendSide?: PaneInput['sendSide'];
}

export interface PaneCommandArgs {
  agents: readonly Agent[];
  api: Api;
  onUnauthorized: () => void;
  links: PaneLinks;
  chat: PaneChat;
  onThreadState?: PaneInput['onThreadState'];
}

export interface PaneCommands {
  host: CommandHost;
  routineDialog: RoutineDialogHostProps;
}

type Finish = (shared: SharedContext) => CommandContext;
type Placement = Pick<PaneInput, 'panelAgentId' | 'inRoom'>;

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

export function useChatCommands(args: PaneCommandArgs & { agent: Agent }): PaneCommands {
  const { agent } = args;
  const finish: Finish = (shared) => ({ ...shared, surface: 'chat', agent });
  return usePane('chat', args, finish, { panelAgentId: agent.id, inRoom: false });
}

export interface RoomCommandArgs extends PaneCommandArgs {
  room: Room;
  members: readonly Agent[];
  onRoomChange: (room: Room) => void;
}

export function useRoomCommands(args: RoomCommandArgs): PaneCommands {
  const { room, members, onRoomChange } = args;
  const finish: Finish = (shared) => ({ ...shared, surface: 'room', room, members, onRoomChange });
  return usePane('room', args, finish, { inRoom: true });
}

export function PaneCommandExtras({ commands }: { commands: PaneCommands }) {
  return (
    <>
      <CommandAnnouncer host={commands.host} />
      <RoutineDialogHost {...commands.routineDialog} />
    </>
  );
}
