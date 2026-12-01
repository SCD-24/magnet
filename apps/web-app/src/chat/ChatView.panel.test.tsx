import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';
import type { Agent, Api } from '../api';
import { NO_HISTORY } from '../test/appApi-harness';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

function stubMatchMedia(matches: boolean): void {
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never;
}

const PREFS = {
  quietStartMin: 1320,
  quietEndMin: 420,
  timezone: 'Europe/Paris',
  batchWindowSecs: 900,
};
const BOLT_PREFS = {
  quietStartMin: 60,
  quietEndMin: 120,
  timezone: 'Asia/Tokyo',
  batchWindowSecs: 3600,
};

async function renderChat(onAgentChanged = jest.fn()) {
  const api = {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn().mockResolvedValue(readFixture('set-model.200.json')),
    getLatestThreadEvents: jest.fn().mockResolvedValue(NO_HISTORY),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    listPlans: jest.fn().mockResolvedValue([]),
    getAgentDelegates: jest
      .fn()
      .mockResolvedValue({ agent_id: 'A1', version: 1, can_delegate_to: [] }),
    getNotificationPrefs: jest
      .fn()
      .mockImplementation(async (id: string) => (id === 'A2' ? BOLT_PREFS : PREFS)),
    putNotificationPrefs: jest.fn().mockImplementation(async (_id, prefs) => prefs),
    listAgentSkills: jest.fn().mockResolvedValue([]),
    getAgentSetup: jest.fn().mockResolvedValue({
      key: null,
      title: 'General',
      subAgents: true,
      added: [],
      pendingSkills: [],
      definitionVersion: 1,
    }),
    listSetups: jest.fn().mockResolvedValue([
      {
        key: 'general',
        builtin: true,
        title: 'General',
        description: BUILTIN_SETUPS[0].description,
        tools: [],
        skills: [],
        subAgents: true,
        adds: [],
      },
    ]),
  };
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onAgentChanged={onAgentChanged}
      />,
    );
  });
  return api;
}

function header() {
  return {
    toggle: screen.getByRole('button', { name: 'Agent details', expanded: false }),
    badge: screen.getByRole('button', { name: 'Model: Default model' }),
  };
}
beforeEach(() => window.localStorage.clear());
afterEach(() => delete (window as { matchMedia?: unknown }).matchMedia);

describe('ChatView agent panel (desktop)', () => {
  beforeEach(() => stubMatchMedia(false));

  it('opens from the toggle and from the badge and toggles aria-expanded', async () => {
    await renderChat();
    const { toggle, badge } = header();
    fireEvent.click(toggle);
    expect(screen.getByRole('complementary', { name: '@atlas details' })).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(badge).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(badge);
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(badge).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(badge);
    expect(screen.getByRole('complementary', { name: '@atlas details' })).toBeInTheDocument();
    await screen.findByRole('combobox', { name: 'Model' });
  });

  it('toggles with Ctrl+Shift+I', async () => {
    await renderChat();
    fireEvent.keyDown(document, { key: 'I', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('complementary')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'I', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('closes with X and returns focus to the clicked trigger', async () => {
    await renderChat();
    const { badge } = header();
    badge.focus();
    fireEvent.click(badge);
    fireEvent.click(screen.getByRole('button', { name: 'Close agent panel' }));
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(badge).toHaveFocus();
  });

  it('closes with Escape and returns focus to the clicked trigger', async () => {
    await renderChat();
    const { toggle } = header();
    toggle.focus();
    fireEvent.click(toggle);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', bubbles: true });
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it('stays open and follows the agent selected in the rail', async () => {
    await renderChat();
    fireEvent.click(header().toggle);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    expect(screen.getByRole('complementary', { name: '@bolt details' })).toBeInTheDocument();
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
  });
});

describe('ChatView agent panel model section', () => {
  beforeEach(() => stubMatchMedia(false));

  it('opens from the badge on the focused Model section', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().badge);
    });
    const heading = screen.getByRole('heading', { name: 'Model for @atlas' });
    expect(screen.getByRole('region', { name: 'Model for @atlas' })).toBeInTheDocument();
    expect(heading).toHaveFocus();
  });

  it('opens from the toggle with the section shown and focus on Close', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().toggle);
    });
    expect(screen.getByRole('region', { name: 'Model for @atlas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close agent panel' })).toHaveFocus();
  });

  it('follows the agent selected in the rail', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().badge);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    expect(screen.getByRole('region', { name: 'Model for @bolt' })).toBeInTheDocument();
  });

  it('reports a saved pin through onAgentChanged', async () => {
    const onAgentChanged = jest.fn();
    await renderChat(onAgentChanged);
    await act(async () => {
      fireEvent.click(header().badge);
    });
    fireEvent.focus(await screen.findByRole('combobox', { name: 'Model' }));
    const options = await screen.findAllByRole('option');
    fireEvent.click(options.find((o) => o.textContent?.startsWith('GPT-4o')) as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
    await screen.findByText('Model saved.');
    expect(onAgentChanged).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ model_id: 'gpt-4o' }),
    );
  });
});

describe('ChatView agent panel notifications section', () => {
  beforeEach(() => stubMatchMedia(false));

  async function openPanel() {
    const api = await renderChat();
    await act(async () => {
      fireEvent.click(header().badge);
    });
    return api;
  }

  it('shows the section below Model with labelled controls', async () => {
    const api = await openPanel();
    const model = screen.getByRole('region', { name: 'Model for @atlas' });
    const notifications = screen.getByRole('region', { name: 'Notifications for @atlas' });
    expect(
      model.compareDocumentPosition(notifications) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('22:00'));
    expect(api.getNotificationPrefs).toHaveBeenCalledWith('A1');
    expect(screen.getByLabelText('To')).toHaveValue('07:00');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/Paris');
    expect(screen.getByLabelText('Batch notifications every')).toHaveValue('900');
    expect(screen.getByRole('button', { name: 'Save notification settings' })).toBeEnabled();
  });

  it('follows the agent selected in the rail and fetches its prefs', async () => {
    const api = await openPanel();
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('22:00'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    expect(screen.getByRole('region', { name: 'Notifications for @bolt' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('01:00'));
    expect(api.getNotificationPrefs).toHaveBeenCalledWith('A2');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Asia/Tokyo');
  });

  it('saves with the agent id', async () => {
    const api = await openPanel();
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Batch notifications every'), {
      target: { value: '1800' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(api.putNotificationPrefs).toHaveBeenCalledWith('A1', {
      ...PREFS,
      batchWindowSecs: 1800,
    });
  });
});
describe('ChatView agent panel placeholder sections', () => {
  beforeEach(() => stubMatchMedia(false));

  it('splits Model and Notifications, Routines and Computer across three tabs', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().toggle);
    });
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Overview',
      'Routines',
      'Computer',
    ]);
    const names = screen
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent ?? '');
    expect(names).toEqual([
      'Profile',
      'Current model',
      'Model for @atlas',
      'Delegation',
      'Usage, last 30 days',
      'Spend limits',
      'Notifications for @atlas',
      'Questions',
      'Setup for @atlas',
      'Skills for @atlas',
    ]);
    fireEvent.click(screen.getByRole('tab', { name: 'Routines' }));
    expect(screen.getByRole('heading', { name: 'Routines' })).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: 'Computer' }));
    expect(screen.getByRole('heading', { name: 'Computer' })).toBeVisible();
  });

  it('remembers the last tab when the panel is closed and reopened', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(header().toggle);
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Routines' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close agent panel' }));
    });
    await act(async () => {
      fireEvent.click(header().toggle);
    });
    expect(screen.getByRole('tab', { name: 'Routines' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ChatView agent panel (narrow)', () => {
  beforeEach(() => stubMatchMedia(true));

  it('opens a modal dialog with a back button that traps Tab', async () => {
    await renderChat();
    fireEvent.click(header().toggle);
    const dialog = screen.getByRole('dialog', { name: '@atlas details' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const back = screen.getByRole('button', { name: 'Back to conversation' });
    expect(back).toHaveFocus();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save notification settings' })).toBeEnabled(),
    );
    await screen.findByRole('button', { name: 'Save as setup' });
    const last = await screen.findByRole('button', { name: /^Skills:/ }); // last Overview control (#792)
    fireEvent.keyDown(back, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('ChatView agent panel pinned knowledge', () => {
  beforeEach(() => stubMatchMedia(false));

  it('shows the Pinned knowledge section on the Overview when the agent has pins', async () => {
    const api = await renderChat();
    Object.assign(api, {
      listPins: jest.fn().mockResolvedValue({ pins: [], usedChars: 0, maxChars: 48_000 }),
    });
    await act(async () => {
      fireEvent.click(header().toggle);
    });
    expect(
      await screen.findByRole('heading', { name: 'Pinned knowledge for @atlas' }),
    ).toBeInTheDocument();
  });
});

describe('ChatView agent panel routines', () => {
  beforeEach(() => stubMatchMedia(false));

  it("opens a routine run's conversation in the selected agent's chat", async () => {
    Element.prototype.scrollIntoView = jest.fn();
    const api = await renderChat();
    api.listAllRoutines.mockResolvedValue([
      {
        id: 'R1',
        agent_id: 'A1',
        name: 'Daily digest',
        kind: 'schedule',
        cron: '0 9 * * *',
        timezone: 'Europe/Paris',
        event_filter: null,
        prompt: 'Do it',
        enabled: true,
        created_at: '2025-01-01T00:00:00Z',
        updated_at: '2025-01-01T00:00:00Z',
        version: 1,
        next_fire_at: null,
      },
    ]);
    Object.assign(api, {
      listRoutineRuns: jest.fn().mockResolvedValue({
        runs: [
          {
            task_id: 'T1',
            status: 'completed',
            started_at: '2025-06-08T07:00:00Z',
            finished_at: '2025-06-08T07:01:00Z',
            skipped: false,
            reason: null,
            thread_id: 'TH1',
          },
        ],
        nextAfter: null,
      }),
    });
    await act(async () => {
      fireEvent.click(header().toggle);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Routines' }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Run history' }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Open conversation' }));
    });
    expect(api.getLatestThreadEvents).toHaveBeenCalledWith('TH1');
  });
});
