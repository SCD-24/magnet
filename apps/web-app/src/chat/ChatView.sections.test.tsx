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

async function renderChat() {
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT, COBALT]}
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
const label = () => rail().getByText('TEAMMATES');
const header = (name: RegExp) => rail().getByRole('button', { name });
const item = (name: string) => screen.getByRole('menuitem', { name });
const field = () => screen.getByLabelText('Section name') as HTMLInputElement;
const said = () =>
  screen
    .getAllByRole('status')
    .map((el) => el.textContent)
    .join(' ');
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? '{}').sections ?? [];

function seed(names: string[]): void {
  saveSections(SCOPE, {
    v: 1,
    sections: names.map((name, i) => ({
      id: `s${String(i)}`,
      name,
      open: true,
      agentIds: i === 0 ? ['A2', 'A3'] : [],
    })),
  });
}

async function createSection(name: string): Promise<void> {
  fireEvent.contextMenu(label());
  await act(async () => {
    fireEvent.click(item('New section'));
  });
  fireEvent.change(field(), { target: { value: name } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create section' }));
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

describe('create a section', () => {
  it('the TEAMMATES label menu creates a section, saves it and focuses its header', async () => {
    await renderChat();
    await createSection('  Work  ');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored().map((s: { name: string }) => s.name)).toEqual(['Work']);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(header(/^Work/)).toHaveFocus();
    expect(header(/^Work/)).toHaveTextContent('Work (0)');
    expect(said()).toContain('Section "Work" created.');
  });

  it('opens the menu from the keyboard with Shift+F10 and a click on the label', async () => {
    await renderChat();
    fireEvent.keyDown(label(), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu', { name: 'Section actions' })).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['New section']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(label()).toHaveFocus();
    fireEvent.click(label());
    expect(item('New section')).toBeInTheDocument();
  });

  it('the dialog has a labelled field, focuses it and returns focus on Cancel', async () => {
    await renderChat();
    fireEvent.contextMenu(label());
    await act(async () => {
      fireEvent.click(item('New section'));
    });
    expect(screen.getByRole('dialog', { name: 'New section' })).toBeInTheDocument();
    expect(field()).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(label()).toHaveFocus();
  });

  it.each([
    ['empty', '   ', 'Enter a name.'],
    ['too long', 'x'.repeat(41), 'Use 40 characters or fewer.'],
    ['a duplicate ignoring case', 'WORK', 'You already have a section called "WORK".'],
  ])(
    'shows an inline error for a name that is %s and keeps the dialog open',
    async (_n, v, msg) => {
      seed(['Work']);
      await renderChat();
      fireEvent.contextMenu(label());
      await act(async () => {
        fireEvent.click(item('New section'));
      });
      fireEvent.change(field(), { target: { value: v } });
      fireEvent.click(screen.getByRole('button', { name: 'Create section' }));
      const error = screen.getByRole('alert');
      expect(error).toHaveTextContent(msg);
      expect(field()).toHaveAttribute('aria-invalid', 'true');
      expect(field()).toHaveAttribute('aria-describedby', error.id);
      expect(stored()).toHaveLength(1);
      fireEvent.change(field(), { target: { value: 'Home' } });
      expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    },
  );

  it('says so when ten sections exist', async () => {
    seed(Array.from({ length: 10 }, (_v, i) => `S${String(i)}`));
    await renderChat();
    fireEvent.contextMenu(label());
    await act(async () => {
      fireEvent.click(item('New section'));
    });
    fireEvent.change(field(), { target: { value: 'More' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create section' }));
    expect(screen.getByRole('alert')).toHaveTextContent('You can have up to 10 sections.');
  });
});

describe('rename a section', () => {
  it('the header menu renames it, selects the old name and focuses the header', async () => {
    seed(['Work']);
    await renderChat();
    fireEvent.contextMenu(header(/^Work/));
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      'Rename section',
      'Move section up',
      'Move section down',
      'New section',
      'Delete section',
    ]);
    await act(async () => {
      fireEvent.click(item('Rename section'));
    });
    expect(screen.getByRole('dialog', { name: 'Rename section' })).toBeInTheDocument();
    expect(field().value).toBe('Work');
    fireEvent.change(field(), { target: { value: 'Projects' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(header(/^Projects/)).toHaveTextContent('Projects (2)');
    expect(header(/^Projects/)).toHaveFocus();
    expect(stored()[0].name).toBe('Projects');
    expect(said()).toContain('Section renamed to "Projects".');
  });

  it('keeps the section and allows its own name in another case', async () => {
    seed(['Work']);
    await renderChat();
    fireEvent.contextMenu(header(/^Work/));
    await act(async () => {
      fireEvent.click(item('Rename section'));
    });
    fireEvent.change(field(), { target: { value: 'WORK' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });
    expect(stored()[0].name).toBe('WORK');
  });

  it('opens from the keyboard (ContextMenu key) and an unchanged name just closes', async () => {
    seed(['Work']);
    await renderChat();
    fireEvent.keyDown(header(/^Work/), { key: 'ContextMenu' });
    await act(async () => {
      fireEvent.click(item('Rename section'));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored()[0].name).toBe('Work');
  });
});

describe('delete a section', () => {
  it('removes it at once, announces the result and focuses the TEAMMATES label', async () => {
    seed(['Work']);
    await renderChat();
    expect(rail().queryByText('TEAMMATES')).toBeInTheDocument();
    fireEvent.contextMenu(header(/^Work/));
    await act(async () => {
      fireEvent.click(item('Delete section'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stored()).toEqual([]);
    expect(rail().getByRole('status')).toHaveTextContent(
      'Section "Work" deleted. 2 agents moved to Teammates.',
    );
    expect(label()).toHaveFocus();
    expect(rail().getByRole('button', { name: '@bolt' })).toBeInTheDocument();
  });

  it('Escape closes the menu and returns focus to the header', async () => {
    seed(['Work']);
    await renderChat();
    fireEvent.keyDown(header(/^Work/), { key: 'F10', shiftKey: true });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(header(/^Work/)).toHaveFocus();
    expect(stored()).toHaveLength(1);
  });
});

describe('sections that cannot be stored', () => {
  const failWrites = () =>
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
  const NOTICE =
    "Your sections can't be saved in this browser. They will be gone after you reload.";

  /** The visible notice, not the live region that says the same text. */
  const notice = () => document.querySelector('.section-notice');

  afterEach(() => jest.restoreAllMocks());

  it('shows a notice and announces it once after a section is created', async () => {
    failWrites();
    await renderChat();
    expect(notice()).toBeNull();
    await createSection('Work');
    expect(notice()).toHaveTextContent(NOTICE);
    expect(header(/^Work/)).toBeInTheDocument();
    expect(said().split(NOTICE)).toHaveLength(2);
    expect(said()).toContain('Section "Work" created.');
  });

  it('keeps quiet when storage fails but there are no sections', async () => {
    failWrites();
    await renderChat();
    expect(notice()).toBeNull();
    expect(said().trim()).toBe('');
  });

  it('Dismiss hides the notice; it comes back when a later save fails after one worked', async () => {
    const set = failWrites();
    await renderChat();
    await createSection('Work');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(notice()).toBeNull();
    set.mockRestore();
    await createSection('Ops');
    expect(notice()).toBeNull();
    failWrites();
    await createSection('Play');
    expect(notice()).toHaveTextContent(NOTICE);
  });
});
