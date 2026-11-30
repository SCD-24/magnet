import type { Agent, Api } from '../../api';
import type { SettingsTarget } from '../../settingsLink';
import type { OpenSettingsAt } from '../../settingsOpener';
import type { AgentChatLink } from '../AgentMessageCard';
import type { Turn } from '../chatTypes';
import type { AgentPanel, AgentPanelSection, AgentPanelTab } from '../useAgentPanel';
import type { SignOut } from './signOutContext';
import type { ChatCommandContext, CommandNavigation, NoticeCard, PanelTarget } from './types';
import type { HostBindings } from './useCommandHost';

/** What ChatView's MainSlot spreads into a pane (1:1 or room) that commands navigate with. */
export interface PaneLinks {
  /** The chat layout; its agent panel is the one commands open. */
  layout?: { panel: Pick<AgentPanel, 'show' | 'setTab'> };
  /** The selection: which agent is shown, picking one, and New chat. */
  selection?: { agent: Pick<Agent, 'id'>; select: (id: string) => void; newChat: () => void };
  onOpenSettings?: () => void;
  onOpenSharedFiles?: () => void;
  onOpenAgentChat?: (link: AgentChatLink) => void;
  /** Replaces the app's copy of an agent a command saved. */
  onAgentSaved?: (agent: Agent) => void;
}

/** What a pane gives the part of a command context both surfaces share. */
export interface PaneInput {
  agents: readonly Agent[];
  api: Api;
  pendingTaskIds: readonly string[];
  lastAgentReply: () => string | undefined;
  links: PaneLinks;
  openSettingsAt?: OpenSettingsAt;
  signOut?: SignOut;
  /** Opens the New routine dialog; its outcome is noted through `notify`. */
  openRoutineDialog: (agentId: string, notify: (card: NoticeCard) => void) => void;
  /** The agent whose panel opens when a command names none: the 1:1 chat's; none in a room. */
  panelAgentId?: string;
  /** A room hides the agent panel, so opening it there always selects the agent's chat. */
  inRoom: boolean;
  /** Posts a side question to the pane's thread. */
  sendSide?: SharedContext['sendSide'];
  /** Hands the pane the thread state a command read or saved. */
  onThreadState?: SharedContext['onThreadState'];
}

/** The context fields both surfaces share. */
export type SharedContext = Omit<ChatCommandContext, 'surface' | 'agent'>;

/** The section that stands for a tab when a command opens the panel on a tab. */
const SECTION_OF_TAB: Readonly<Record<AgentPanelTab, AgentPanelSection>> = {
  overview: 'profile',
  routines: 'routines',
  computer: 'computer',
  plans: 'profile',
};

function unavailable(what: string): NoticeCard {
  return { title: `${what} is not available here.`, tone: 'error' };
}

/**
 * The text of the latest agent reply.
 * @param turns - the thread's turns, oldest first.
 * @returns its text, or undefined when no agent replied yet.
 */
export function lastAgentReplyOf(turns: readonly Turn[]): string | undefined {
  return [...turns].reverse().find((turn) => turn.role === 'agent')?.text;
}

/** Shows the panel on a section, or on a tab (Plans after the panel opened on Overview). */
function showPanel(
  panel: Pick<AgentPanel, 'show' | 'setTab'>,
  tab: AgentPanelTab,
  target?: PanelTarget,
) {
  panel.show(null, target?.section ?? SECTION_OF_TAB[tab]);
  if (target?.section === undefined && tab === 'plans') {
    window.setTimeout(() => panel.setTab(tab), 0);
  }
}

function panelOpener(input: PaneInput, notify: (card: NoticeCard) => void) {
  return (tab: AgentPanelTab, target?: PanelTarget): void => {
    const panel = input.links.layout?.panel;
    const selection = input.links.selection;
    const agentId = target?.agentId ?? input.panelAgentId;
    if (!panel || !selection) return notify(unavailable('The agent panel'));
    if (agentId === undefined) return notify({ title: 'Name an agent by @handle.', tone: 'error' });
    if (!input.inRoom && agentId === selection.agent.id) return showPanel(panel, tab, target);
    selection.select(agentId);
    // After the render that shows that agent, so its panel and its remembered tab change.
    window.setTimeout(() => showPanel(panel, tab, target), 0);
  };
}

function settingsOpener(input: PaneInput, notify: (card: NoticeCard) => void) {
  return (route: SettingsTarget): void => {
    if (input.openSettingsAt) input.openSettingsAt(route);
    else if (input.links.onOpenSettings) input.links.onOpenSettings();
    else notify(unavailable('Settings'));
  };
}

/** A late result must not take the user out of the chat they went to meanwhile. */
function whileOpen<T extends unknown[]>(bound: HostBindings, go: (...args: T) => void) {
  return (...args: T): void => {
    if (bound.isOpen()) go(...args);
  };
}

function navigationOf(input: PaneInput, bound: HostBindings): CommandNavigation {
  const { links } = input;
  const { notify } = bound;
  const missing = (what: string) => (): void => notify(unavailable(what));
  const noSignOut = (): Promise<void> =>
    Promise.reject(new Error('Sign out is not available here.'));
  return {
    newChat: whileOpen(bound, links.selection?.newChat ?? missing('New chat')),
    openAgentChat: whileOpen(bound, links.onOpenAgentChat ?? missing('Another chat')),
    openSharedFiles: links.onOpenSharedFiles ?? missing('Shared files'),
    openRoutineDialog: (agentId) => input.openRoutineDialog(agentId, notify),
    signOut: input.signOut ?? noSignOut,
  };
}

/**
 * The context fields both surfaces share, for one run bound to its thread.
 * @param input - what the pane gives.
 * @param bound - the run's thread and the helpers bound to it.
 * @returns the shared fields; the pane adds its surface fields.
 */
export function sharedContext(input: PaneInput, bound: HostBindings): SharedContext {
  const { notify } = bound;
  return {
    agents: input.agents,
    threadId: bound.threadId,
    pendingTaskIds: input.pendingTaskIds,
    api: input.api,
    openPanelTab: panelOpener(input, notify),
    openSettings: settingsOpener(input, notify),
    notify,
    isOpen: bound.isOpen,
    withdraw: bound.withdraw,
    attachedFiles: bound.attachedFiles,
    setComposerText: bound.setComposerText,
    openFilePicker: bound.openFilePicker,
    beginLeaving: bound.beginLeaving,
    lastAgentReply: input.lastAgentReply,
    navigation: navigationOf(input, bound),
    sendSide: input.sendSide,
    onThreadState: input.onThreadState,
    onAgentSaved: input.links.onAgentSaved,
  };
}
