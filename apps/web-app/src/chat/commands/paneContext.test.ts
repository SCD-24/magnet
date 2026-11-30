import type { Api } from '../../api';
import { lastAgentReplyOf, sharedContext, type PaneInput, type PaneLinks } from './paneContext';
import type { NoticeCard } from './types';

function setup(links: PaneLinks, extra: Partial<PaneInput> = {}) {
  const notify = jest.fn<void, [NoticeCard]>();
  const input: PaneInput = {
    agents: [],
    api: {} as Api,
    pendingTaskIds: ['T9'],
    lastAgentReply: () => 'reply',
    links,
    openRoutineDialog: jest.fn(),
    panelAgentId: 'A1',
    inRoom: false,
    ...extra,
  };
  const bound = {
    ...{ threadId: 'TH', notify, setComposerText: jest.fn(), openFilePicker: jest.fn() },
    ...{ beginLeaving: jest.fn(() => jest.fn()) },
    ...{ withdraw: jest.fn(), isOpen: jest.fn(() => true), attachedFiles: jest.fn(() => 0) },
  };
  return { ctx: sharedContext(input, bound), notify, input, bound };
}

function fakeLinks(agentId = 'A1') {
  const panel = { show: jest.fn(), setTab: jest.fn() };
  const selection = { agent: { id: agentId }, select: jest.fn(), newChat: jest.fn() };
  return { layout: { panel }, selection, panel };
}

describe('sharedContext openPanelTab', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("opens the shown agent's panel on a tab or a section, at once", () => {
    const links = fakeLinks();
    const { ctx } = setup(links);
    ctx.openPanelTab('routines');
    ctx.openPanelTab('overview', { section: 'delegates' });
    expect(links.panel.show.mock.calls).toEqual([
      [null, 'routines'],
      [null, 'delegates'],
    ]);
    expect(links.selection.select).not.toHaveBeenCalled();
  });

  it('shows the Plans tab after opening the panel', () => {
    const links = fakeLinks();
    setup(links).ctx.openPanelTab('plans');
    expect(links.panel.show).toHaveBeenCalledWith(null, 'profile');
    jest.runAllTimers();
    expect(links.panel.setTab).toHaveBeenCalledWith('plans');
  });

  it("selects another agent's chat first, from a room even for the shown agent", () => {
    const links = fakeLinks('A1');
    const { ctx } = setup(links, { inRoom: true, panelAgentId: undefined });
    ctx.openPanelTab('overview', { agentId: 'A1', section: 'skills' });
    expect(links.selection.select).toHaveBeenCalledWith('A1');
    expect(links.panel.show).not.toHaveBeenCalled();
    jest.runAllTimers();
    expect(links.panel.show).toHaveBeenCalledWith(null, 'skills');
  });

  it('asks for a handle in a room without one, and notes a missing panel', () => {
    const { ctx, notify } = setup(fakeLinks(), { inRoom: true, panelAgentId: undefined });
    ctx.openPanelTab('overview');
    expect(notify).toHaveBeenLastCalledWith({ title: 'Name an agent by @handle.', tone: 'error' });
    const bare = setup({});
    bare.ctx.openPanelTab('overview');
    expect(bare.notify).toHaveBeenCalledWith({
      title: 'The agent panel is not available here.',
      tone: 'error',
    });
  });
});

describe('sharedContext navigation', () => {
  it('uses the given links and notes the missing ones', async () => {
    const links = { ...fakeLinks(), onOpenSharedFiles: jest.fn() };
    const openRoutineDialog = jest.fn();
    const { ctx, notify } = setup(links, { openRoutineDialog });
    ctx.navigation.newChat();
    ctx.navigation.openSharedFiles();
    ctx.navigation.openRoutineDialog('A2');
    ctx.navigation.openAgentChat({ agentId: 'A2', threadId: 'T', messageId: '' });
    expect(links.selection.newChat).toHaveBeenCalled();
    expect(links.onOpenSharedFiles).toHaveBeenCalled();
    expect(openRoutineDialog).toHaveBeenCalledWith('A2', notify);
    expect(notify).toHaveBeenCalledWith({
      title: 'Another chat is not available here.',
      tone: 'error',
    });
    await expect(ctx.navigation.signOut()).rejects.toThrow('Sign out is not available here.');
  });

  it('does not leave the chat the user went to while a command was waiting', () => {
    const links = { ...fakeLinks(), onOpenAgentChat: jest.fn() };
    const { ctx, bound } = setup(links);
    bound.isOpen.mockReturnValue(false);
    ctx.navigation.newChat();
    ctx.navigation.openAgentChat({ agentId: 'A2', threadId: 'T', messageId: '' });
    expect(links.selection.newChat).not.toHaveBeenCalled();
    expect(links.onOpenAgentChat).not.toHaveBeenCalled();
  });

  it('opens Settings at a route when the app gives an opener, else the plain Settings', () => {
    const openSettingsAt = jest.fn();
    const onOpenSettings = jest.fn();
    setup({ onOpenSettings }, { openSettingsAt }).ctx.openSettings({ tab: 'account' });
    expect(openSettingsAt).toHaveBeenCalledWith({ tab: 'account' });
    setup({ onOpenSettings }).ctx.openSettings({ tab: 'account' });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('carries the thread, pending tasks, last reply and the agent-saved hook', () => {
    const onAgentSaved = jest.fn();
    const { ctx } = setup({ onAgentSaved });
    expect(ctx.onAgentSaved).toBe(onAgentSaved);
    expect(ctx.threadId).toBe('TH');
    expect(ctx.pendingTaskIds).toEqual(['T9']);
    expect(ctx.lastAgentReply()).toBe('reply');
  });
});

describe('lastAgentReplyOf', () => {
  it('is the latest agent turn text', () => {
    const turns = [
      { id: '1', role: 'agent' as const, text: 'old' },
      { id: '2', role: 'agent' as const, text: 'new' },
      { id: '3', role: 'user' as const, text: 'thanks' },
    ];
    expect(lastAgentReplyOf(turns)).toBe('new');
    expect(lastAgentReplyOf([])).toBeUndefined();
  });
});
