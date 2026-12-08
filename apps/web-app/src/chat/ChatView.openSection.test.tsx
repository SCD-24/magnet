import { act, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { NO_HISTORY } from '../test/appApi-harness';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const PREFS = {
  quietStartMin: 1320,
  quietEndMin: 420,
  timezone: 'Europe/Paris',
  batchWindowSecs: 900,
};

const api = {
  listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
  getLatestThreadEvents: jest.fn().mockResolvedValue(NO_HISTORY),
  listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
  listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  listAllRoutines: jest.fn().mockResolvedValue([]),
  listPlans: jest.fn().mockResolvedValue([]),
  getAgentDelegates: jest
    .fn()
    .mockResolvedValue({ agent_id: 'A1', version: 1, can_delegate_to: [] }),
  getNotificationPrefs: jest.fn().mockResolvedValue(PREFS),
  listAgentSkills: jest.fn().mockResolvedValue([]),
  getAgentSetup: jest.fn().mockResolvedValue({
    key: null,
    title: 'General',
    subAgents: true,
    added: [],
    pendingSkills: [],
    definitionVersion: 1,
  }),
  listSetups: jest.fn().mockResolvedValue([]),
};

const chat = (openAgent?: { id: string; nonce: number; section?: 'computer' }) => (
  <ChatView
    agents={[ATLAS, BOLT]}
    api={api as unknown as Api}
    stream={() => () => undefined}
    newId={() => 'ID'}
    stepUp={jest.fn()}
    onUnauthorized={jest.fn()}
    onAgentChanged={jest.fn()}
    openAgent={openAgent}
  />
);

beforeEach(() => {
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never;
});

describe('ChatView open request with a panel section (the Secrets page "give its own computer")', () => {
  it("opens the named agent's panel on its Computer tab", async () => {
    const view = render(chat());
    await act(async () => undefined);
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    await act(async () => view.rerender(chat({ id: 'A2', nonce: 1, section: 'computer' })));
    await screen.findByRole('complementary', { name: '@bolt details' });
    expect(screen.getByRole('tab', { name: 'Computer', selected: true })).toBeVisible();
  });

  it('opens no panel for a request without a section', async () => {
    const view = render(chat());
    await act(async () => undefined);
    await act(async () => view.rerender(chat({ id: 'A2', nonce: 1 })));
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });
});
