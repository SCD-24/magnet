import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';
import { saveSections } from './railSections';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const COBALT: Agent = { id: 'A3', handle: 'cobalt', status: 'active', version: 3 };
const SCOPE = 'ann';
const KEY = `magnet.rail.sections.${SCOPE}`;

function fakeApi(): Api {
  return {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 900,
    }),
  } as unknown as Api;
}

async function renderChat(agents: Agent[] = [ATLAS, BOLT, COBALT], archived: Agent[] = []) {
  await act(async () => {
    render(
      <ChatView
        agents={agents}
        archivedAgents={archived}
        api={fakeApi()}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        storageScope={SCOPE}
      />,
    );
  });
}

const rail = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const header = (name: RegExp) => rail().getByRole('button', { name });
const row = (handle: string) => rail().getByRole('button', { name: handle });
const item = (name: string) => screen.getByRole('menuitem', { name });
const stored = () =>
  JSON.parse(window.localStorage.getItem(KEY) ?? '{}').sections as {
    name: string;
    open: boolean;
    agentIds: string[];
  }[];
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

function seed(sections: { name: string; agentIds?: string[]; open?: boolean }[]): void {
  saveSections(SCOPE, {
    v: 1,
    sections: sections.map((s, i) => ({
      id: `s${String(i)}`,
      name: s.name,
      open: s.open ?? true,
      agentIds: s.agentIds ?? [],
    })),
  });
}

async function openMove(handle: string): Promise<void> {
  fireEvent.contextMenu(row(handle));
  await act(async () => {
    fireEvent.click(item('Move to section…'));
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never;
});

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('move an agent to a section', () => {
  it('lists No section, each section and New section…, starting on where the agent is', async () => {
    seed([{ name: 'Work', agentIds: ['A2'] }, { name: 'Home' }]);
    await renderChat();
    await openMove('@bolt');
    expect(screen.getByRole('dialog', { name: 'Move to section' })).toBeInTheDocument();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.parentElement?.textContent?.trim())).toEqual([
      'No section',
      'Work (current)',
      'Home',
      'New section…',
    ]);
    expect(screen.getByRole('radio', { name: /^Work/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /^Work/ })).toHaveFocus();
    expect(screen.getByRole('group', { name: 'Section for @bolt' })).toBeInTheDocument();
  });

  it('moves the agent, opens the section, saves, announces and focuses the row', async () => {
    seed([{ name: 'Work', open: false }]);
    await renderChat();
    await openMove('@atlas');
    fireEvent.click(screen.getByRole('radio', { name: 'Work' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    });
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored()[0]).toMatchObject({ open: true, agentIds: ['A1'] });
    expect(header(/^Work/)).toHaveTextContent('Work (1)');
    expect(rail().getByRole('status')).toHaveTextContent('Moved @atlas to Work.');
    expect(row('@atlas')).toHaveFocus();
  });

  it('No section returns the agent to TEAMMATES', async () => {
    seed([{ name: 'Work', agentIds: ['A2'] }]);
    await renderChat();
    await openMove('@bolt');
    fireEvent.click(screen.getByRole('radio', { name: 'No section' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    });
    expect(stored()[0]?.agentIds).toEqual([]);
    expect(rail().getByRole('status')).toHaveTextContent('Moved @bolt to Teammates.');
  });

  it('keeps one section per agent', async () => {
    seed([{ name: 'Work', agentIds: ['A2'] }, { name: 'Home' }]);
    await renderChat();
    await openMove('@bolt');
    fireEvent.click(screen.getByRole('radio', { name: 'Home' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    });
    expect(stored().map((s) => s.agentIds)).toEqual([[], ['A2']]);
  });

  it('Move on the current choice just closes; Cancel changes nothing', async () => {
    seed([{ name: 'Work', agentIds: ['A2'] }]);
    await renderChat();
    await openMove('@bolt');
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await openMove('@bolt');
    fireEvent.click(screen.getByRole('radio', { name: 'No section' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored()[0]?.agentIds).toEqual(['A2']);
    expect(row('@bolt')).toHaveFocus();
  });

  it('New section… opens the name dialog and puts the agent in the new section', async () => {
    await renderChat();
    await openMove('@cobalt');
    fireEvent.click(screen.getByRole('radio', { name: 'New section…' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    });
    expect(screen.getByRole('dialog', { name: 'New section' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Section name'), { target: { value: 'Ops' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create section' }));
    });
    await flush();
    expect(stored()).toMatchObject([{ name: 'Ops', agentIds: ['A3'] }]);
    expect(rail().getByRole('status')).toHaveTextContent('Moved @cobalt to Ops.');
  });

  it('disables New section… at ten sections and says why', async () => {
    seed(Array.from({ length: 10 }, (_v, i) => ({ name: `S${String(i)}` })));
    await renderChat();
    await openMove('@atlas');
    const radio = screen.getByRole('radio', { name: /New section/ });
    expect(radio).toBeDisabled();
    expect(radio.parentElement).toHaveTextContent('(you have 10 already)');
  });

  it('is not offered for an archived agent', async () => {
    const OLD: Agent = { id: 'A9', handle: 'old', status: 'archived', version: 1 };
    await renderChat([ATLAS], [OLD]);
    fireEvent.contextMenu(rail().getByRole('button', { name: /@old/ }));
    expect(screen.queryByRole('menuitem', { name: 'Move to section…' })).toBeNull();
  });
});

describe('reorder sections by menu', () => {
  const names = () => stored().map((s) => s.name);

  it('Move section down and up change the order, save it and announce the position', async () => {
    seed([{ name: 'Work' }, { name: 'Home' }, { name: 'Ops' }]);
    await renderChat();
    fireEvent.contextMenu(header(/^Work/));
    await act(async () => {
      fireEvent.click(item('Move section down'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(names()).toEqual(['Home', 'Work', 'Ops']);
    expect(rail().getByRole('status')).toHaveTextContent(
      'Section "Work" moved to position 2 of 3.',
    );
    expect(header(/^Work/)).toHaveFocus();
    fireEvent.contextMenu(header(/^Work/));
    await act(async () => {
      fireEvent.click(item('Move section up'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(names()).toEqual(['Work', 'Home', 'Ops']);
  });

  it('disables Move section up on the first and Move section down on the last', async () => {
    seed([{ name: 'Work' }, { name: 'Home' }]);
    await renderChat();
    fireEvent.contextMenu(header(/^Work/));
    expect(item('Move section up')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Move section down')).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.contextMenu(header(/^Home/));
    expect(item('Move section down')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item('Move section down'));
    expect(names()).toEqual(['Work', 'Home']);
  });

  it('a hidden agent keeps its section when the section moves', async () => {
    seed([{ name: 'Work', agentIds: ['A2'] }, { name: 'Home' }]);
    await renderChat();
    fireEvent.contextMenu(header(/^Work/));
    await act(async () => {
      fireEvent.click(item('Move section down'));
    });
    expect(stored().find((s) => s.name === 'Work')?.agentIds).toEqual(['A2']);
  });
});
