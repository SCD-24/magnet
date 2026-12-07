import type { Room } from '@magnet/api-contract';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import { PageViews, type PageViewsProps } from '../PageViews';
import { AGENT, ME, agents, file, roomsPage, setup } from './sharedFilesView-harness';

/** A room as the view reads it: only the id and title matter here. */
const room = (id: string, title: string) => ({ id, title }) as unknown as Room;
const PLANNING = room('r1', 'Planning');

const SEED = [
  file('rooms/r1/plan.md', ME),
  file('rooms/r2/notes.md', ME),
  file('agents/ag1/x.md', AGENT),
  file('a.txt', ME),
];

/** Names of the rows in the table, the name cell of each. */
const rowNames = (): string[] =>
  screen.getAllByRole('rowheader').map((cell) => cell.textContent ?? '');

describe('SharedFilesView room folders', () => {
  it('lists the room folders last at the root, after the agent folders', async () => {
    setup(SEED, roomsPage([PLANNING]));
    await screen.findByRole('table');
    const names = rowNames();
    expect(names).toHaveLength(3);
    expect(names[0]).toContain('a.txt');
    expect(names[1]).toContain('Agent folders');
    expect(names[2]).toContain('Room folders');
  });

  it('shows the room title and the agent handle, the id when the room is not known', async () => {
    setup(SEED, roomsPage([PLANNING]));
    fireEvent.click(await screen.findByRole('button', { name: 'Room folders (folder)' }));
    expect(await screen.findByRole('button', { name: 'Planning (folder)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'r2 (folder)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Planning (folder)' }));
    expect(screen.getByRole('navigation', { name: 'Folder path' })).toHaveTextContent(
      'Room folders',
    );
    expect(screen.getByRole('navigation', { name: 'Folder path' })).toHaveTextContent('Planning');
    fireEvent.click(screen.getByRole('button', { name: 'Shared files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Agent folders (folder)' }));
    expect(screen.getByRole('button', { name: '@researcher (folder)' })).toBeInTheDocument();
  });

  it('gives the room folder no checkbox or menu, but its rooms a checkbox and a menu', async () => {
    setup(SEED, roomsPage([PLANNING]));
    await screen.findByRole('table');
    expect(screen.queryByRole('checkbox', { name: 'Select Room folders' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More actions for Room folders' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Room folders (folder)' }));
    expect(await screen.findByRole('checkbox', { name: 'Select Planning' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More actions for Planning' })).toBeInTheDocument();
  });

  it('offers no New folder inside the room folder', async () => {
    setup(SEED, roomsPage([PLANNING]));
    fireEvent.click(await screen.findByRole('button', { name: 'Room folders (folder)' }));
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'New folder' })).not.toBeInTheDocument();
  });

  it('names the room in the delete dialog of its folder', async () => {
    setup(SEED, roomsPage([PLANNING]));
    fireEvent.click(await screen.findByRole('button', { name: 'Room folders (folder)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Planning' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByRole('dialog', { name: 'Delete Planning?' })).toBeInTheDocument();
    expect(screen.getByText("This is a room's folder.")).toBeInTheDocument();
  });
});

const openRoomFolders = async (): Promise<void> => {
  fireEvent.click(await screen.findByRole('button', { name: 'Room folders (folder)' }));
};

/** Picks an item from a row's menu. */
const choose = (row: string, item: string): void => {
  fireEvent.click(screen.getByRole('button', { name: `More actions for ${row}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
};

describe('SharedFilesView room list', () => {
  it('asks once for every room, archived ones included, across pages', async () => {
    const listRooms = jest
      .fn()
      .mockResolvedValueOnce({ rooms: [PLANNING], nextPageToken: 'p2' })
      .mockResolvedValueOnce({ rooms: [room('r2', 'Old retro')], nextPageToken: '' });
    const view = setup(SEED, listRooms);
    await openRoomFolders();
    expect(await screen.findByRole('button', { name: 'Old retro (folder)' })).toBeInTheDocument();
    await view.emit('shared_file.updated');
    expect(listRooms.mock.calls).toEqual([
      [{ includeArchived: true, pageToken: undefined }],
      [{ includeArchived: true, pageToken: 'p2' }],
    ]);
  });

  it('does not ask for rooms until a room file is listed', async () => {
    const view = setup([file('a.txt', ME)]);
    await screen.findByRole('table');
    expect(view.listRooms).not.toHaveBeenCalled();
    view.change(SEED);
    await view.emit('shared_file.created');
    expect(view.listRooms).toHaveBeenCalledTimes(1);
  });

  it('lists the files and shows the ids when the room list fails', async () => {
    const listRooms = jest.fn(async () => Promise.reject(new Error('down')));
    const view = setup(SEED, listRooms);
    await openRoomFolders();
    expect(listRooms).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'r1 (folder)' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(view.onUnauthorized).not.toHaveBeenCalled();
  });

  it('reports an expired session, but not once the view is gone', async () => {
    const expired = new ApiError(401, 'unauthorized');
    const open = setup(
      SEED,
      jest.fn(async () => Promise.reject(expired)),
    );
    await screen.findByRole('table');
    await act(async () => undefined);
    expect(open.onUnauthorized).toHaveBeenCalledTimes(1);
    open.unmount();
    let fail: (error: unknown) => void = () => undefined;
    const gone = setup(
      SEED,
      jest.fn(() => new Promise((_, reject) => (fail = reject))),
    );
    await screen.findByRole('table');
    gone.unmount();
    await act(async () => fail(expired));
    expect(gone.onUnauthorized).not.toHaveBeenCalled();
  });
});

describe('SharedFilesView status lines', () => {
  it('names the room and the agent a file was moved to', async () => {
    setup(SEED, roomsPage([PLANNING]));
    await screen.findByRole('table');
    for (const [source, dest, label] of [
      ['a.txt', /Planning/, 'Planning'],
      ['a.txt', /@researcher/, '@researcher'],
    ] as const) {
      choose(source, 'Move');
      fireEvent.click(await screen.findByRole('radio', { name: dest }));
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
      expect(await screen.findByText(`a.txt moved to ${label}`)).toBeInTheDocument();
    }
  });

  it('names the room whose folder was deleted', async () => {
    setup(SEED, roomsPage([PLANNING]));
    await openRoomFolders();
    await screen.findByRole('button', { name: 'Planning (folder)' });
    choose('Planning', 'Delete');
    fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));
    expect(await screen.findByText('Planning deleted')).toBeInTheDocument();
  });
});

describe('PageViews Shared files', () => {
  it('hands the view the app client that lists rooms', async () => {
    const listRooms = roomsPage([PLANNING]);
    const props = {
      session: { agents },
      api: { listRooms },
      sharedFiles: { listAllSharedFiles: async () => SEED },
      sharedRoute: { open: true, hide: jest.fn() },
      settingsRoute: {},
      reviewRoute: { open: false },
      oauthCallbackRoute: { open: false },
      stream: () => () => undefined,
      onUnauthorized: jest.fn(),
    } as unknown as PageViewsProps;
    render(<PageViews {...props} />);
    await openRoomFolders();
    expect(await screen.findByRole('button', { name: 'Planning (folder)' })).toBeInTheDocument();
  });
});
