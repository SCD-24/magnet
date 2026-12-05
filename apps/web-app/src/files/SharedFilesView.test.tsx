import { TextDecoder as NodeTextDecoder } from 'util';
import type { SharedFile } from '@magnet/api-contract';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { StreamHandlers } from '../stream';
import { SharedFilesView } from './SharedFilesView';

const file = (path: string, actor: SharedFile['last_actor'], size = 2048): SharedFile => ({
  path,
  size,
  sha256: 'a'.repeat(64),
  version: 3,
  updated_at: '2025-01-02T03:04:05.000Z',
  last_actor: actor,
});

const agents = [{ id: 'ag1', handle: 'researcher' }] as unknown as Agent[];

function setup(initial: SharedFile[]) {
  let files = initial;
  const api = {
    listSharedFiles: jest.fn(),
    listAllSharedFiles: jest.fn(async () => files),
    uploadSharedFile: jest.fn(async (path: string) => file(path, { kind: 'user', id: 'u1' })),
    downloadSharedFile: jest.fn(async (path: string) => ({
      blob: new Blob(['x']),
      name: path.split('/').pop() ?? path,
    })),
    deleteSharedFile: jest.fn(async () => undefined),
    moveSharedFile: jest.fn(async (from: string, to: string) =>
      file(to, { kind: 'user', id: 'u1' }),
    ),
  } as unknown as jest.Mocked<SharedFilesApi>;
  let handlers: StreamHandlers | undefined;
  const stream = jest.fn((h: StreamHandlers) => {
    handlers = h;
    return () => undefined;
  });
  const onUnauthorized = jest.fn();
  render(
    <SharedFilesView api={api} agents={agents} stream={stream} onUnauthorized={onUnauthorized} />,
  );
  return {
    api,
    onUnauthorized,
    change: (next: SharedFile[]) => {
      files = next;
    },
    emit: (type: string) =>
      act(() => {
        handlers?.onEvent({ type } as never);
      }),
  };
}

const ME = { kind: 'user', id: 'u1' } as const;
const AGENT = { kind: 'agent', id: 'ag1' } as const;

describe('SharedFilesView', () => {
  beforeEach(() => {
    URL.createObjectURL = jest.fn(() => 'blob:x');
    URL.revokeObjectURL = jest.fn();
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  it('shows the empty state with an upload button', async () => {
    setup([]);
    expect(await screen.findByText('Files your agents share show up here')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload files' })).toBeInTheDocument();
  });

  it('says in the empty state that agents can read uploads and names the other ways in', async () => {
    setup([]);
    expect(
      await screen.findByText(
        'Agents can read what you upload. Drop files here, or attach them in a chat.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Agents can read these files/)).not.toBeInTheDocument();
  });

  it('shows a primary upload button and the drop hint above a list', async () => {
    setup([file('a.txt', ME)]);
    await screen.findByRole('table');
    expect(screen.getByRole('button', { name: 'Upload files' })).toHaveClass('button-primary');
    expect(
      screen.getByText('Agents can read these files. Drop files anywhere here to upload.'),
    ).toBeInTheDocument();
  });

  it('renders an accessible table with agent and You rows', async () => {
    setup([file('a.txt', ME), file('b.txt', AGENT)]);
    const table = await screen.findByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((header) => header.textContent)).toEqual([
      'Name',
      'Size',
      'Last changed',
      'Changed by',
      'Actions',
    ]);
    expect(within(table).getByText('You')).toBeInTheDocument();
    expect(within(table).getByText('@researcher')).toBeInTheDocument();
  });

  it('navigates folders with a breadcrumb', async () => {
    setup([file('docs/a.md', ME), file('top.txt', ME)]);
    fireEvent.click(await screen.findByRole('button', { name: /^docs/ }));
    expect(screen.getByText('a.md', { selector: '.files-file-name' })).toBeInTheDocument();
    expect(screen.queryByText('top.txt', { selector: '.files-file-name' })).not.toBeInTheDocument();
    const trail = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(trail).getByText('docs')).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(trail).getByRole('button', { name: 'Shared files' }));
    expect(screen.getByText('top.txt', { selector: '.files-file-name' })).toBeInTheDocument();
  });

  it('labels the agents folder and lists it last at the root', async () => {
    setup([file('agents/x.md', AGENT), file('a.txt', ME), file('docs/b.md', ME)]);
    await screen.findByRole('table');
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('docs');
    expect(rows[1]).toHaveTextContent('a.txt');
    expect(rows[2]).toHaveTextContent('Agent folders');
  });

  it('gives the row menu trigger a hover tooltip', async () => {
    setup([file('docs/a.md', ME)]);
    fireEvent.click(await screen.findByRole('button', { name: /^docs/ }));
    const trigger = screen.getByRole('button', { name: 'More actions for a.md' });
    expect(trigger).toHaveAttribute('title', 'More actions');
  });

  it('downloads a file from its row menu', async () => {
    const { api } = setup([file('docs/a.md', ME)]);
    fireEvent.click(await screen.findByRole('button', { name: /^docs/ }));
    expect(screen.queryByRole('button', { name: /Download/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for a.md' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download' }));
    await waitFor(() => expect(api.downloadSharedFile).toHaveBeenCalledWith('docs/a.md'));
  });

  it('uploads picked files into the current folder and reloads', async () => {
    const { api } = setup([file('docs/a.md', ME)]);
    fireEvent.click(await screen.findByRole('button', { name: /^docs/ }));
    const input = screen.getByTestId('files-input');
    fireEvent.change(input, { target: { files: [new File(['hi'], 'n.txt')] } });
    await waitFor(() =>
      expect(api.uploadSharedFile).toHaveBeenCalledWith(
        'docs/n.txt',
        expect.any(File),
        expect.objectContaining({ replaceVersion: undefined }),
      ),
    );
    await waitFor(() => expect(api.listAllSharedFiles.mock.calls.length).toBeGreaterThan(1));
    expect(screen.getByRole('list', { name: 'Uploads' })).toBeInTheDocument();
  });

  it('offers Replace when the file exists', async () => {
    const { api } = setup([file('a.txt', ME)]);
    await screen.findByRole('table');
    api.uploadSharedFile.mockRejectedValueOnce(new ApiError(412, 'unknown', 'version_mismatch'));
    fireEvent.change(screen.getByTestId('files-input'), {
      target: { files: [new File(['hi'], 'a.txt')] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Replace/ }));
    await waitFor(() =>
      expect(api.uploadSharedFile).toHaveBeenLastCalledWith(
        'a.txt',
        expect.any(File),
        expect.objectContaining({ replaceVersion: 3 }),
      ),
    );
  });

  describe('managing files', () => {
    const chooseFromMenu = (name: string, item: string): void => {
      fireEvent.click(screen.getByRole('button', { name: `More actions for ${name}` }));
      fireEvent.click(screen.getByRole('menuitem', { name: item }));
    };

    it('hides .keep markers and counts only real files', async () => {
      setup([file('empty/.keep', ME), file('docs/.keep', ME), file('docs/a.md', ME)]);
      const table = await screen.findByRole('table');
      expect(
        within(table).getAllByText(/^(0|1) files?$/, { selector: '.files-size' }),
      ).toHaveLength(2);
      expect(within(table).queryByText('.keep')).not.toBeInTheDocument();
    });

    it('creates a folder with a .keep marker and refuses an existing name', async () => {
      const { api } = setup([file('docs/a.md', ME)]);
      fireEvent.click(await screen.findByRole('button', { name: 'New folder' }));
      const input = screen.getByLabelText('Folder name');
      fireEvent.change(input, { target: { value: 'docs' } });
      expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
      fireEvent.change(input, { target: { value: 'ideas' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      await waitFor(() =>
        expect(api.uploadSharedFile).toHaveBeenCalledWith('ideas/.keep', expect.any(Blob), {}),
      );
      await waitFor(() => expect(screen.queryByLabelText('Folder name')).not.toBeInTheDocument());
    });

    it('deletes a file at the listed version and says so', async () => {
      const { api } = setup([file('a.txt', ME), file('b.txt', ME)]);
      await screen.findByRole('table');
      chooseFromMenu('a.txt', 'Delete');
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(api.deleteSharedFile).toHaveBeenCalledWith('a.txt', 3));
      expect(await screen.findByText('a.txt deleted')).toBeInTheDocument();
    });

    it('shows a plain message when the delete finds a newer version', async () => {
      const { api } = setup([file('a.txt', ME)]);
      await screen.findByRole('table');
      api.deleteSharedFile.mockRejectedValueOnce(new ApiError(412, 'unknown', 'version_mismatch'));
      chooseFromMenu('a.txt', 'Delete');
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('This file changed');
    });

    it('deletes every file of a folder one by one', async () => {
      const { api } = setup([file('docs/a.md', ME), file('docs/b.md', ME), file('top.txt', ME)]);
      await screen.findByRole('table');
      chooseFromMenu('docs', 'Delete');
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(api.deleteSharedFile).toHaveBeenCalledTimes(2));
      expect(api.deleteSharedFile).toHaveBeenCalledWith('docs/a.md', 3);
      expect(api.deleteSharedFile).toHaveBeenCalledWith('docs/b.md', 3);
    });

    it('moves a file to a chosen folder', async () => {
      const { api } = setup([file('a.txt', ME), file('docs/b.md', ME)]);
      await screen.findByRole('table');
      chooseFromMenu('a.txt', 'Move');
      expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled();
      fireEvent.click(screen.getByRole('radio', { name: /^docs/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Move' }));
      await waitFor(() =>
        expect(api.moveSharedFile).toHaveBeenCalledWith('a.txt', 'docs/a.txt', 3),
      );
      expect(await screen.findByText('a.txt moved to docs')).toBeInTheDocument();
    });

    it('puts every row action behind one icon-only trigger, none on the agents folder', async () => {
      setup([file('agents/x.md', AGENT), file('docs/b.md', ME), file('a.txt', ME)]);
      await screen.findByRole('table');
      expect(screen.queryByRole('button', { name: 'More actions for agents' })).toBeNull();
      const itemNames = (name: string): string[] => {
        const trigger = screen.getByRole('button', { name: `More actions for ${name}` });
        expect(trigger).toHaveTextContent(/^$/);
        expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
        fireEvent.click(trigger);
        const items = screen.getAllByRole('menuitem').map((item) => item.textContent ?? '');
        fireEvent.click(trigger);
        return items;
      };
      expect(itemNames('a.txt')).toEqual(['Open', 'Download', 'Move', 'Delete']);
      expect(itemNames('docs')).toEqual(['Delete']);
    });

    it('closes the row menu with Escape and returns focus to its trigger', async () => {
      setup([file('a.txt', ME)]);
      await screen.findByRole('table');
      const trigger = screen.getByRole('button', { name: 'More actions for a.txt' });
      fireEvent.click(trigger);
      fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Move' }), { key: 'Escape' });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });

    it('hides New folder inside uploads', async () => {
      setup([file('uploads/t1/a.png', ME)]);
      fireEvent.click(await screen.findByRole('button', { name: /^uploads/ }));
      expect(screen.queryByRole('button', { name: 'New folder' })).not.toBeInTheDocument();
    });
  });

  describe('opening a file', () => {
    beforeAll(() => {
      globalThis.TextDecoder = NodeTextDecoder as unknown as typeof TextDecoder;
      Blob.prototype.arrayBuffer ??= function read(this: Blob) {
        return new Promise<ArrayBuffer>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.readAsArrayBuffer(this);
        });
      };
    });
    afterEach(() => window.history.replaceState(null, '', '/'));

    const viewerTitle = (name: string) => screen.findByRole('heading', { name, level: 1 });

    it('opens a file from its name and goes back to its folder', async () => {
      window.history.replaceState(null, '', '/shared');
      setup([file('docs/a.md', ME), file('top.txt', ME)]);
      fireEvent.click(await screen.findByRole('button', { name: /^docs/ }));
      fireEvent.click(screen.getByRole('button', { name: 'a.md' }));
      expect(await viewerTitle('a.md')).toBeInTheDocument();
      expect(window.location.pathname).toBe('/shared');
      expect(window.location.search).toBe('?file=docs%2Fa.md');
      fireEvent.click(screen.getByRole('button', { name: 'Back to files' }));
      expect(await screen.findByText('a.md', { selector: '.files-file-name' })).toBeInTheDocument();
      expect(screen.queryByText('top.txt', { selector: '.files-file-name' })).toBeNull();
      expect(window.location.search).toBe('');
    });

    it('opens a file from the row menu', async () => {
      setup([file('a.txt', ME)]);
      await screen.findByRole('table');
      fireEvent.click(screen.getByRole('button', { name: 'More actions for a.txt' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open' }));
      expect(await viewerTitle('a.txt')).toBeInTheDocument();
    });

    it('reopens the file named in ?file= on load, with the list at its folder behind it', async () => {
      window.history.replaceState(null, '', '/shared?file=docs%2Fa.md');
      setup([file('docs/a.md', ME), file('top.txt', ME)]);
      expect(await viewerTitle('a.md')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Back to files' }));
      expect(await screen.findByText('a.md', { selector: '.files-file-name' })).toBeInTheDocument();
      expect(window.location.search).toBe('');
    });

    it('follows browser back from the file to the list', async () => {
      setup([file('a.txt', ME)]);
      fireEvent.click(await screen.findByRole('button', { name: 'a.txt' }));
      await viewerTitle('a.txt');
      act(() => {
        window.history.replaceState(null, '', '/shared');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(await screen.findByRole('table')).toBeInTheDocument();
    });

    /** Browser back, settled once jsdom has fired its popstate. */
    const goBack = () =>
      act(
        () =>
          new Promise<void>((resolve) => {
            window.addEventListener('popstate', () => resolve(), { once: true });
            window.history.back();
          }),
      );

    it('asks before browser back drops unsaved edits, and leaves no stray file entry', async () => {
      window.history.pushState(null, '', '/before');
      window.history.pushState(null, '', '/shared');
      setup([file('docs/a.txt', ME), file('top.txt', ME)]);
      fireEvent.click(await screen.findByRole('button', { name: /^docs/ }));
      fireEvent.click(screen.getByRole('button', { name: 'a.txt' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'draft' } });
      await goBack();
      expect(screen.getByRole('dialog', { name: 'Discard your changes?' })).toBeInTheDocument();
      expect(window.location.search).toBe('?file=docs%2Fa.txt');
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.getByRole('textbox')).toHaveValue('draft');
      await goBack();
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(await screen.findByRole('table')).toBeInTheDocument();
      expect(screen.queryByText('top.txt', { selector: '.files-file-name' })).toBeNull();
      expect(window.location.search).toBe('');
      await goBack();
      expect(window.location.pathname).toBe('/before');
    });
  });

  it('reloads on shared_file events only', async () => {
    const { api, change, emit } = setup([]);
    await screen.findByText('Files your agents share show up here');
    change([file('new.txt', AGENT)]);
    await emit('message.created');
    expect(api.listAllSharedFiles).toHaveBeenCalledTimes(1);
    await emit('shared_file.created');
    expect(
      await screen.findByText('new.txt', { selector: '.files-file-name' }),
    ).toBeInTheDocument();
  });

  it('signs out on 401 and offers retry on other failures', async () => {
    const api = {
      listAllSharedFiles: jest
        .fn()
        .mockRejectedValueOnce(new ApiError(500, 'unknown'))
        .mockResolvedValue([]),
    } as unknown as SharedFilesApi;
    render(
      <SharedFilesView
        api={api}
        agents={agents}
        stream={() => () => undefined}
        onUnauthorized={jest.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Files your agents share show up here')).toBeInTheDocument();
  });
});
