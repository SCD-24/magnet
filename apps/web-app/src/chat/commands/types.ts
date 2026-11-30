import type { Room, ThreadState } from '@magnet/api-contract';
import type { Agent, Api } from '../../api';
import type { SettingsTarget } from '../../settingsLink';
import type { AgentChatLink } from '../AgentMessageCard';
import type { AgentPanelSection, AgentPanelTab } from '../useAgentPanel';

/** Where a composer lives: a room, or a 1:1 agent chat. */
export type Surface = 'room' | 'chat';

/** A button on a notice card. */
export interface NoticeAction {
  label: string;
  run: () => void;
}

/** One line of a notice card; with `run` the label is a button (e.g. a link to an approval card). */
export interface NoticeItem {
  label: string;
  detail?: string;
  run?: () => void;
}

/** A gauge on a notice card, e.g. how much of the context window is in use. */
export interface NoticeMeter {
  value: number;
  max: number;
  /** Names the gauge for assistive technology. */
  label: string;
  /** The reading in words, shown beside the gauge. */
  text: string;
}

/** Local output of a command: only this user sees it and it is not persisted. */
export interface NoticeCard {
  title: string;
  /** Plain text; newlines are kept. */
  body?: string;
  /** A gauge shown under the body. */
  meter?: NoticeMeter;
  items?: readonly NoticeItem[];
  /** Buttons under the content, e.g. to confirm a destructive command. */
  actions?: readonly NoticeAction[];
  /** 'info' when omitted. */
  tone?: 'info' | 'error';
}

/** The arguments typed after a command name. */
export interface CommandArgs {
  /** A leading '@handle' argument, without the '@'; absent when the arguments do not start with one. */
  handle?: string;
  /** The arguments after the handle, trimmed; empty when there are none. */
  text: string;
  /** All arguments, trimmed, with the handle left in place (for free text that may start with '@'). */
  raw: string;
}

/** The panel section and agent to open a tab on. */
export interface PanelTarget {
  /** The agent whose panel opens; the 1:1 chat's agent when omitted. */
  agentId?: string;
  section?: AgentPanelSection;
}

/** Places a command can send the user. */
export interface CommandNavigation {
  /** Starts a new 1:1 chat. */
  newChat: () => void;
  openAgentChat: (link: AgentChatLink) => void;
  openSharedFiles: () => void;
  openRoutineDialog: (agentId: string) => void;
  signOut: () => Promise<void>;
}

interface BaseContext {
  /** Every agent the user knows, to resolve handles (also of agents outside the room). */
  agents: readonly Agent[];
  threadId: string;
  /** Tasks of this thread that have not ended. */
  pendingTaskIds: readonly string[];
  api: Api;
  openPanelTab: (tab: AgentPanelTab, target?: PanelTarget) => void;
  openSettings: (route: SettingsTarget) => void;
  notify: (card: NoticeCard) => void;
  /** True while the user is still in this chat; false once they opened another. */
  isOpen: () => boolean;
  /** Takes a card this run posted out of the thread (e.g. a confirmation gone stale). */
  withdraw: (card: NoticeCard) => void;
  /** How many files the pane's composer holds now; they are lost when the chat is left. */
  attachedFiles: () => number;
  setComposerText: (text: string) => void;
  openFilePicker: () => void;
  /**
   * Says a command that opens another chat is running: the composer takes no files until the
   * returned function is called (when the command settled, whether it left or failed).
   */
  beginLeaving: (command: string) => () => void;
  /** Text of the latest agent reply in this thread; undefined when there is none. */
  lastAgentReply: () => string | undefined;
  navigation: CommandNavigation;
  /**
   * Posts a side question (`/btw`) to this thread; `targetAgentId` names a room member. Rejects
   * when the post failed. Absent where the pane cannot post one.
   */
  sendSide?: (text: string, targetAgentId?: string) => Promise<void>;
  /** Hands the UI the thread state a command read or saved (goal, title, archive). */
  onThreadState?: (state: ThreadState) => void;
  /** Hands the app an agent the server returned after a command saved or re-read it. */
  onAgentSaved?: (agent: Agent) => void;
}

/** Context of a command run in a 1:1 agent chat. */
export interface ChatCommandContext extends BaseContext {
  surface: 'chat';
  agent: Agent;
}

/** Context of a command run in a room. */
export interface RoomCommandContext extends BaseContext {
  surface: 'room';
  room: Room;
  /** The room's agent members. */
  members: readonly Agent[];
  /** Hands the UI the room the Platform returned after a change. */
  onRoomChange: (room: Room) => void;
}

/** What a command can see and do; narrow on `surface`. */
export type CommandContext = ChatCommandContext | RoomCommandContext;

/** One slash command. */
export interface SlashCommand {
  /** Without the '/', lower case. */
  name: string;
  /** Other names that run it, without the '/', lower case. */
  aliases?: readonly string[];
  /** Where it is offered; elsewhere it is unknown. */
  surfaces: readonly Surface[];
  /** Argument hint shown beside the name, e.g. '[@handle]'. */
  argsHint?: string;
  /**
   * Set when the command takes free text (for some arguments, when a function): it is refused
   * while a long paste added to a command draft waits as a file, as that text would be dropped.
   */
  freeText?: boolean | ((args: CommandArgs) => boolean);
  /** One line. */
  description: string;
  run: (ctx: CommandContext, args: CommandArgs) => void | Promise<void>;
}
