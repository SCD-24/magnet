import { TextDecoder as NodeTextDecoder } from 'util';
import type { SharedFile } from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { MAX_EDIT_BYTES, MAX_PREVIEW_BYTES } from './filePreview';
import { FileViewer } from './FileViewer';

const ME = { kind: 'user', id: 'u1' } as const;
const agents = [{ id: 'ag1', handle: 'researcher' }] as unknown as Agent[];

const row = (path: string, version = 3, size = 10): SharedFile => ({
  path,
  size,
  sha256: 'a'.repeat(64),
  version,
  updated_at: '2025-01-02T03:04:05.000Z',
  last_actor: ME,
});

const read = (blob: Blob): Promise<string> => blob.text();

/** Like the server, the list `prefix` is a folder: 'a/b' (or 'a/b/') lists only paths under 'a/b/'. */
const inFolder = (path: string, prefix?: string): boolean => {
  const folder = prefix?.replace(/\/+$/, '') ?? '';
  return folder === '' || path.startsWith(`${folder}/`);
};

interface Options {
  size?: number;
  type?: string;
  content?: BlobPart;
  missing?: boolean;
  /** Version the list reports when it lags behind the bytes' ETag version. */
  listed?: number;
}

function setup(path: string, options: Options = {}) {
  /** `listed` is the version the list reports; `version` is the one the download's ETag names. */
  const current = {
    version: 3,
    listed: options.listed,
    content: options.content ?? 'hello\tworld',
  };
  const api = {
    listAllSharedFiles: jest.fn(async (prefix?: string) =>
      (options.missing ? [] : [row(path, current.listed ?? current.version, options.size)]).filter(
        (candidate) => inFolder(candidate.path, prefix),
      ),
    ),
    downloadSharedFile: jest.fn(async () => ({
      blob: new Blob([current.content], { type: options.type ?? '' }),
      name: path,
      version: current.version,
    })),
    uploadSharedFile: jest.fn(async () => row(path, current.version + 1)),
  } as unknown as jest.Mocked<SharedFilesApi>;
  const onBack = jest.fn();
  const view = render(
    <FileViewer
      api={api}
      path={path}
      agents={agents}
      onBack={onBack}
      onUnauthorized={jest.fn()}
      onSaved={jest.fn()}
    />,
  );
  return { api, onBack, current, view };
}

beforeAll(() => {
  globalThis.TextDecoder = NodeTextDecoder as unknown as typeof TextDecoder;
  Blob.prototype.arrayBuffer ??= function readBytes(this: Blob) {
    return new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.readAsArrayBuffer(this);
    });
  };
  Blob.prototype.text ??= function readText(this: Blob) {
    return new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsText(this);
    });
  };
});

beforeEach(() => {
  URL.createObjectURL = jest.fn(() => 'blob:x');
  URL.revokeObjectURL = jest.fn();
});

describe('FileViewer: viewing', () => {
  it('moves focus to the file name heading on open', () => {
    setup('notes/todo.txt');
    expect(screen.getByRole('heading', { level: 1, name: 'todo.txt' })).toHaveFocus();
  });

  it('shows the header facts and text in a scrollable monospace block', async () => {
    setup('notes/a.txt');
    expect(await screen.findByRole('heading', { name: 'a.txt', level: 1 })).toBeInTheDocument();
    const block = await screen.findByRole('region', { name: 'Contents of a.txt' });
    expect(block).toHaveTextContent('hello world');
    expect(block.textContent).toContain('\t');
    expect(screen.getByText('10 B')).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('never renders HTML from a text file', async () => {
    setup('page.html', { content: '<b id="x">bold</b>' });
    const block = await screen.findByRole('region', { name: 'Contents of page.html' });
    expect(block).toHaveTextContent('<b id="x">bold</b>');
    expect(document.getElementById('x')).toBeNull();
  });

  it('renders markdown and toggles to its source', async () => {
    setup('README.md', { content: '# Title\n\n<i id="raw">x</i>' });
    expect(await screen.findByRole('heading', { name: 'Title' })).toBeInTheDocument();
    expect(document.getElementById('raw')).toBeNull();
    const rendered = screen.getByRole('button', { name: 'Rendered' });
    expect(rendered).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    const source = screen.getByRole('region', { name: 'Contents of README.md' });
    expect(source).toHaveTextContent('# Title');
    expect(screen.queryByRole('heading', { name: 'Title' })).toBeNull();
  });

  it('shows an image from a blob URL and revokes it on unmount', async () => {
    const { view } = setup('logo.svg', { type: 'application/octet-stream' });
    const image = await screen.findByRole('img', { name: 'logo.svg' });
    expect(image).toHaveAttribute('src', 'blob:x');
    const blob = (URL.createObjectURL as jest.Mock).mock.calls[0][0] as Blob;
    expect(blob.type).toBe('image/svg+xml');
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x');
  });

  it('shows a PDF in the browser viewer with a Download fallback', async () => {
    setup('paper.pdf');
    const pdf = await screen.findByTestId('file-pdf');
    expect(pdf).toHaveAttribute('type', 'application/pdf');
    expect(pdf).toHaveAttribute('data', 'blob:x');
    expect(within(pdf).getByRole('button', { name: 'Download paper.pdf' })).toBeInTheDocument();
  });

  it('has no preview for unknown types', async () => {
    setup('archive.zip', { type: 'application/zip' });
    expect(await screen.findByText('No preview for this file type')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download archive.zip' })).toBeInTheDocument();
    expect(screen.getByText('Not a text file')).toBeInTheDocument();
  });

  it('has no preview for text that is not valid UTF-8, and no Edit', async () => {
    setup('bad.txt', { content: new Uint8Array([0xff, 0xfe, 0x00]) });
    expect(await screen.findByText('No preview for this file type')).toBeInTheDocument();
    expect(screen.getByText('Not a text file')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('does not download files over 5 MB', async () => {
    const { api } = setup('big.txt', { size: MAX_PREVIEW_BYTES + 1 });
    expect(await screen.findByText('Too large to preview')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download big.txt' })).toBeInTheDocument();
    expect(api.downloadSharedFile).not.toHaveBeenCalled();
  });

  it.each([
    ['uploads/t1/a.txt', 10, 'Chat attachments are read-only'],
    ['mid.txt', MAX_EDIT_BYTES + 1, 'Too large to edit here'],
  ])('shows why %s is read-only', async (path, size, reason) => {
    setup(path, { size });
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it.each([
    ['notes/deep/todo.txt', 'notes/deep'],
    ['todo.txt', undefined],
  ])('finds %s by listing its folder, not the file path', async (path, folder) => {
    const { api } = setup(path);
    const name = path.split('/').pop() ?? path;
    expect(await screen.findByRole('region', { name: `Contents of ${name}` })).toBeInTheDocument();
    expect(api.listAllSharedFiles).toHaveBeenCalledWith(folder);
    expect(screen.queryByText('This file no longer exists.')).toBeNull();
  });

  it('says so when the file no longer exists', async () => {
    setup('gone.txt', { missing: true });
    expect(await screen.findByText('This file no longer exists.')).toBeInTheDocument();
  });
});

async function startEditing(path = 'notes/a.txt', options: Options = {}) {
  const ctx = setup(path, options);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const box = screen.getByRole('textbox', { name: `Contents of ${path.split('/').pop()}` });
  return { ...ctx, box };
}

describe('FileViewer: editing', () => {
  it('edits in a plain textarea without spellcheck or autocorrect', async () => {
    const { box } = await startEditing();
    expect(box).toHaveValue('hello\tworld');
    expect(box).toHaveAttribute('spellcheck', 'false');
    expect(box).toHaveAttribute('autocorrect', 'off');
    expect(box).toHaveAttribute('autocapitalize', 'off');
  });

  it('saves with If-Match of the opened version, shows the text and says Saved', async () => {
    const { api, box } = await startEditing('README.md', { type: 'text/markdown' });
    fireEvent.change(box, { target: { value: '# New' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
    const [path, blob, options] = api.uploadSharedFile.mock.calls[0] ?? [];
    expect(path).toBe('README.md');
    expect(options).toEqual({ replaceVersion: 3 });
    expect(blob?.type).toBe('text/markdown');
    expect(await read(blob as Blob)).toBe('# New');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('heading', { name: 'New' })).toBeInTheDocument();
  });

  it('saves with If-Match of the downloaded version when the list is older', async () => {
    const { api } = await startEditing('notes/a.txt', { listed: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.uploadSharedFile).toHaveBeenCalledWith('notes/a.txt', expect.any(Blob), {
        replaceVersion: 3,
      }),
    );
  });

  it('saves with Ctrl+S and Cmd+S, as UTF-8 text when the type was unknown', async () => {
    const { api, box } = await startEditing();
    fireEvent.change(box, { target: { value: 'changed' } });
    fireEvent.keyDown(box, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.uploadSharedFile).toHaveBeenCalledTimes(1));
    expect(api.uploadSharedFile.mock.calls[0]?.[1].type).toBe('text/plain;charset=utf-8');
    expect(await screen.findByRole('region', { name: 'Contents of a.txt' })).toHaveTextContent(
      'changed',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'again' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 's', metaKey: true });
    await waitFor(() => expect(api.uploadSharedFile).toHaveBeenCalledTimes(2));
    expect(api.uploadSharedFile.mock.calls[1]?.[2]).toEqual({ replaceVersion: 4 });
  });

  it('asks before Cancel throws away changes', async () => {
    const { box } = await startEditing();
    fireEvent.change(box, { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const dialog = screen.getByRole('dialog', { name: 'Discard your changes?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('textbox')).toHaveValue('draft');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('region', { name: 'Contents of a.txt' })).toHaveTextContent('hello');
  });

  it('cancels without asking when nothing changed', async () => {
    await startEditing();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('asks before Back leaves unsaved changes and warns on tab close', async () => {
    const { box, onBack } = await startEditing();
    fireEvent.change(box, { target: { value: 'draft' } });
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Back to files' }));
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onBack).toHaveBeenCalled();
  });

  it('shows a lasting notice on a version clash, with Copy my text and Reload latest', async () => {
    const { api, box, current } = await startEditing();
    const writeText = jest.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    api.uploadSharedFile.mockRejectedValueOnce(new ApiError(412, 'unknown', 'version_mismatch'));
    fireEvent.change(box, { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('This file changed since you opened it.');
    expect(within(notice).queryByRole('button', { name: /close|dismiss/i })).toBeNull();
    fireEvent.click(within(notice).getByRole('button', { name: 'Copy my text' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('mine'));
    current.content = 'theirs';
    current.version = 5;
    fireEvent.click(within(notice).getByRole('button', { name: 'Reload latest' }));
    expect(await screen.findByRole('region', { name: 'Contents of a.txt' })).toHaveTextContent(
      'theirs',
    );
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(api.uploadSharedFile).toHaveBeenLastCalledWith('notes/a.txt', expect.any(Blob), {
        replaceVersion: 5,
      }),
    );
  });

  it('shows other save errors and keeps the text', async () => {
    const { api, box } = await startEditing();
    api.uploadSharedFile.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    fireEvent.change(box, { target: { value: 'keep me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the file");
    expect(screen.getByRole('textbox')).toHaveValue('keep me');
  });
});
