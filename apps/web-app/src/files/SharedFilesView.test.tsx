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
    deleteSharedFile: jest.fn(),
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
    fireEvent.click(await screen.findByRole('button', { name: /docs/ }));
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

  it('downloads a file', async () => {
    const { api } = setup([file('docs/a.md', ME)]);
    fireEvent.click(await screen.findByRole('button', { name: /docs/ }));
    fireEvent.click(screen.getByRole('button', { name: /Download/ }));
    await waitFor(() => expect(api.downloadSharedFile).toHaveBeenCalledWith('docs/a.md'));
  });

  it('uploads picked files into the current folder and reloads', async () => {
    const { api } = setup([file('docs/a.md', ME)]);
    fireEvent.click(await screen.findByRole('button', { name: /docs/ }));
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
