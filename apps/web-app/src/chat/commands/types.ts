import type { Room, ThreadState } from '@magnet/api-contract';
import type { Agent, Api } from '../../api';
import type { SettingsTarget } from '../../settingsLink';
import type { AgentChatLink } from '../AgentMessageCard';
import type { AgentPanelSection, AgentPanelTab } from '../useAgentPanel';

export type Surface = 'room' | 'chat';

export interface NoticeAction {
  label: string;
  run: () => void;
}

export interface NoticeItem {
  label: string;
  detail?: string;
  run?: () => void;
}

export interface NoticeMeter {
  value: number;
  max: number;
  label: string;
  text: string;
}

export interface NoticeCard {
  title: string;
  body?: string;
  meter?: NoticeMeter;
  items?: readonly NoticeItem[];
  actions?: readonly NoticeAction[];
  tone?: 'info' | 'error';
}

export interface CommandArgs {
  handle?: string;
  text: string;
  raw: string;
}

export interface PanelTarget {
  agentId?: string;
  section?: AgentPanelSection;
}

export interface CommandNavigation {
  newChat: () => void;
  openAgentChat: (link: AgentChatLink) => void;
  openSharedFiles: () => void;
  openRoutineDialog: (agentId: string) => void;
  signOut: () => Promise<void>;
}

interface BaseContext {
  agents: readonly Agent[];
  threadId: string;
  pendingTaskIds: readonly string[];
  api: Api;
  openPanelTab: (tab: AgentPanelTab, target?: PanelTarget) => void;
  openSettings: (route: SettingsTarget) => void;
  notify: (card: NoticeCard) => void;
  isOpen: () => boolean;
  withdraw: (card: NoticeCard) => void;
  attachedFiles: () => number;
  setComposerText: (text: string) => void;
  openFilePicker: () => void;
  beginLeaving: (command: string) => () => void;
  lastAgentReply: () => string | undefined;
  navigation: CommandNavigation;
  sendSide?: (text: string, targetAgentId?: string) => Promise<void>;
  onThreadState?: (state: ThreadState) => void;
  onAgentSaved?: (agent: Agent) => void;
}

export interface ChatCommandContext extends BaseContext {
  surface: 'chat';
  agent: Agent;
}

export interface RoomCommandContext extends BaseContext {
  surface: 'room';
  room: Room;
  members: readonly Agent[];
  onRoomChange: (room: Room) => void;
}

export type CommandContext = ChatCommandContext | RoomCommandContext;

export interface SlashCommand {
  name: string;
  aliases?: readonly string[];
  surfaces: readonly Surface[];
  argsHint?: string;
  freeText?: boolean | ((args: CommandArgs) => boolean);
  description: string;
  run: (ctx: CommandContext, args: CommandArgs) => void | Promise<void>;
}
