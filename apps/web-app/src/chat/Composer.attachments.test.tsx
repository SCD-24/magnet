import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { Composer, type ComposerProps } from './Composer';
import { SharedImageProvider } from './sharedImageContext';

function area(): HTMLTextAreaElement {
  return screen.getByRole('textbox') as HTMLTextAreaElement;
}

function type(text: string): void {
  fireEvent.change(area(), { target: { value: text } });
}

describe('Composer attachments', () => {
  const MIB = 1024 * 1024;
  const SHA = 'a'.repeat(64);
  const rowFor = (file: File, threadId: string) => ({
    path: `uploads/${threadId}/01JAAAAAAAAAAAAAAAAAAAAAAA-${file.name}`,
    size: file.size,
    sha256: SHA,
    version: 1,
    updated_at: '2025-01-02T03:04:05.000Z',
    last_actor: { kind: 'user' as const, id: 'u1' },
  });
  const png = (name = 'a.png') => new File(['bytes'], name, { type: 'image/png' });
  const sized = (name: string, size: number, type = 'text/plain') => {
    const file = new File(['x'], name, { type });
    Object.defineProperty(file, 'size', { value: size });
    return file;
  };
  const uploadMock = jest.fn();
  const deleteMock = jest.fn();
  const onUnauthorized = jest.fn();
  const access = {
    api: {
      uploadChatAttachment: uploadMock,
      deleteSharedFile: deleteMock,
    } as unknown as SharedFilesApi,
    openFiles: jest.fn(),
  };

  function renderTray(over: Partial<ComposerProps> = {}) {
    const onSend = jest.fn();
    const view = render(
      <SharedImageProvider value={access}>
        <Composer
          busy={false}
          onSend={onSend}
          attachments={{ threadId: 'T1', onUnauthorized }}
          {...over}
        />
      </SharedImageProvider>,
    );
    return { onSend, ...view };
  }

  const settle = () => act(async () => undefined);
  const send = () => screen.getByRole('button', { name: 'Send' });
  const trayNames = () =>
    within(screen.getByRole('list', { name: 'Attached files' }))
      .getAllByRole('listitem')
      .map((item) => item.querySelector('.composer-file-name')?.textContent);

  async function pick(...files: File[]) {
    fireEvent.change(screen.getByTestId('composer-file-input'), { target: { files } });
    await settle();
  }

  /** Uploads that stay in flight until the test settles them. */
  function holdUploads() {
    const held: { resolve: (row: unknown) => void; reject: (e: unknown) => void; file: File }[] =
      [];
    uploadMock.mockImplementation(
      (_thread: string, file: File) =>
        new Promise((resolve, reject) => held.push({ resolve, reject, file })),
    );
    return held;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    uploadMock.mockImplementation(async (threadId: string, file: File) => rowFor(file, threadId));
    deleteMock.mockResolvedValue(undefined);
    URL.createObjectURL = jest.fn((blob: Blob) => `blob:${(blob as File).name}`);
    URL.revokeObjectURL = jest.fn();
  });

  it('offers no attach control without a shared-files client or target', () => {
    render(<Composer busy={false} onSend={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull();
  });

  it('adds a picked file and sends its reference with the text', async () => {
    const { onSend } = renderTray();
    await pick(png());
    expect(uploadMock).toHaveBeenCalledWith('T1', expect.any(File), expect.anything());
    expect(trayNames()).toEqual(['a.png']);
    type(' look ');
    fireEvent.keyDown(area(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('look', [
      {
        path: 'uploads/T1/01JAAAAAAAAAAAAAAAAAAAAAAA-a.png',
        version: 1,
        sha256: SHA,
        name: 'a.png',
        mediaType: 'image/png',
        size: 5,
      },
    ]);
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('sends a message with only attachments and labels an untyped file', async () => {
    const { onSend } = renderTray();
    await pick(new File(['x'], 'notes'));
    fireEvent.click(send());
    expect(onSend).toHaveBeenCalledWith('', [
      expect.objectContaining({ name: 'notes', mediaType: 'application/octet-stream' }),
    ]);
  });

  it('adds a dropped file and highlights the box while dragging', async () => {
    const { container } = renderTray();
    const box = container.querySelector('.composer-box') as HTMLElement;
    const dataTransfer = { types: ['Files'], files: [png('dropped.png')] };
    fireEvent.dragEnter(box, { dataTransfer });
    expect(box).toHaveClass('composer-box-dragging');
    fireEvent.drop(box, { dataTransfer });
    await settle();
    expect(box).not.toHaveClass('composer-box-dragging');
    expect(trayNames()).toEqual(['dropped.png']);
  });

  it('adds a pasted image under a generated name and keeps a real file name', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
    renderTray();
    const clipboardData = {
      types: ['Files'],
      files: [png('image.png'), new File(['y'], 'report.pdf', { type: 'application/pdf' })],
    };
    fireEvent.paste(area(), { clipboardData });
    await settle();
    expect(trayNames()).toEqual(['pasted-image-1700000000000.png', 'report.pdf']);
    jest.restoreAllMocks();
  });

  it('leaves a paste with no files to the textarea', () => {
    renderTray();
    const event = { clipboardData: { types: ['text/plain'], files: [] } };
    expect(fireEvent.paste(area(), event)).toBe(true);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('keeps Send disabled while an upload is in flight, then enables it', async () => {
    const held = holdUploads();
    const { onSend } = renderTray();
    await pick(png());
    type('hello');
    expect(send()).toBeDisabled();
    fireEvent.keyDown(area(), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('progressbar', { name: 'Uploading a.png' })).toBeInTheDocument();
    const [first] = held;
    await act(async () => first?.resolve(rowFor(png(), 'T1')));
    expect(send()).toBeEnabled();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('sends at most three uploads at once, then the queued ones', async () => {
    const held = holdUploads();
    renderTray();
    await pick(png('1.png'), png('2.png'), png('3.png'), png('4.png'));
    expect(uploadMock).toHaveBeenCalledTimes(3);
    await act(async () => held[0]?.resolve(rowFor(png('1.png'), 'T1')));
    expect(uploadMock).toHaveBeenCalledTimes(4);
  });

  it('deletes a finished upload removed from the tray and sends without it', async () => {
    renderTray();
    await pick(png());
    expect(send()).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    expect(deleteMock).toHaveBeenCalledWith('uploads/T1/01JAAAAAAAAAAAAAAAAAAAAAAA-a.png', 1);
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
    expect(send()).toBeDisabled();
  });

  it('ignores a failed delete', async () => {
    deleteMock.mockRejectedValue(new ApiError(404, 'not_found'));
    renderTray();
    await pick(png());
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('aborts an upload removed in flight and deletes it if it still landed', async () => {
    const held = holdUploads();
    renderTray();
    await pick(png());
    const options = uploadMock.mock.calls[0]?.[2] as { signal: AbortSignal };
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    expect(options.signal.aborted).toBe(true);
    expect(deleteMock).not.toHaveBeenCalled();
    await act(async () => held[0]?.resolve(rowFor(png(), 'T1')));
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
  });

  it('shows the limits before anything is uploaded', () => {
    renderTray();
    expect(
      screen.getByText(
        'Up to 10 files per message, 25 MB each. Images over 3.9 MB will not reach the model.',
      ),
    ).toBeInTheDocument();
  });

  it('refuses a file over 25 MB before uploading', async () => {
    renderTray();
    await pick(sized('big.zip', 25 * MIB + 1));
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('big.zip: over the 25 MB limit.');
  });

  it('accepts a file of exactly 25 MB', async () => {
    renderTray();
    await pick(sized('edge.zip', 25 * MIB));
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  it('refuses files past ten in one message before uploading', async () => {
    renderTray();
    await pick(...Array.from({ length: 9 }, (_, i) => png(`${String(i)}.png`)));
    await pick(png('ten.png'), png('eleven.png'));
    await settle();
    expect(uploadMock).toHaveBeenCalledTimes(10);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'eleven.png: only 10 files fit in one message.',
    );
  });

  it('warns on the chip of an image too large for the model', async () => {
    renderTray();
    await pick(sized('huge.png', 4 * MIB, 'image/png'), sized('fine.png', MIB, 'image/png'));
    expect(screen.getAllByText('Too large for the model to see')).toHaveLength(1);
  });

  it.each([
    [413, 'too_large', 'over the 25 MB limit'],
    [429, 'rate_limited', 'Too many uploads'],
    [507, 'quota_exceeded', 'storage is full'],
    [400, 'invalid_request', 'cannot take that file'],
    [500, '', 'Upload failed'],
  ])('maps a %i refusal to readable text and frees the tray', async (status, reason, text) => {
    uploadMock.mockRejectedValue(new ApiError(status, 'unknown', reason));
    renderTray();
    await pick(png());
    expect(screen.getByRole('alert')).toHaveTextContent(`a.png: `);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
  });

  it('reports an expired session', async () => {
    uploadMock.mockRejectedValue(new ApiError(401, 'unauthorized'));
    renderTray();
    await pick(png());
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['image/svg+xml', 'x.svg'],
    ['text/html', 'x.html'],
    ['application/xhtml+xml', 'x.xhtml'],
    ['', 'x'],
  ])('gives %s a name chip and no preview', async (mime, name) => {
    renderTray();
    await pick(new File(['<svg/>'], name, { type: mime }));
    expect(trayNames()).toEqual([name]);
    expect(screen.queryByRole('img')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])(
    'previews %s and never links to it',
    async (mime) => {
      const { container } = renderTray();
      await pick(new File(['x'], 'pic', { type: mime }));
      expect(screen.getByRole('img', { name: 'Preview of pic' })).toHaveAttribute(
        'src',
        'blob:pic',
      );
      expect(container.querySelector('a, iframe, embed, object')).toBeNull();
    },
  );

  it('revokes a preview on remove, on send and on unmount', async () => {
    const first = renderTray();
    await pick(png('one.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove one.png' }));
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:one.png');
    await pick(png('two.png'));
    fireEvent.click(send());
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:two.png');
    await pick(png('three.png'));
    first.unmount();
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:three.png');
  });

  it('aborts uploads and does not start queued ones on unmount', async () => {
    holdUploads();
    const { unmount } = renderTray();
    await pick(png('1.png'), png('2.png'), png('3.png'), png('4.png'));
    const options = uploadMock.mock.calls[0]?.[2] as { signal: AbortSignal };
    unmount();
    expect(options.signal.aborted).toBe(true);
    expect(uploadMock).toHaveBeenCalledTimes(3);
  });

  it('waits for the thread id before uploading', async () => {
    renderTray({ attachments: { onUnauthorized } });
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
    fireEvent.paste(area(), { clipboardData: { types: ['Files'], files: [png()] } });
    await settle();
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('not ready');
  });

  it('turns attaching off when the composer is disabled', () => {
    const { container } = renderTray({ disabled: true });
    expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull();
    const box = container.querySelector('.composer-box') as HTMLElement;
    fireEvent.drop(box, { dataTransfer: { types: ['Files'], files: [png()] } });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('reaches attach and remove by keyboard, with accessible names', async () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    renderTray();
    await pick(png());
    const attach = screen.getByRole('button', { name: 'Attach files' });
    const remove = screen.getByRole('button', { name: 'Remove a.png' });
    for (const control of [attach, remove]) {
      expect(control.tagName).toBe('BUTTON');
      expect(control).toHaveAttribute('type', 'button');
      expect(control.tabIndex).toBe(0);
    }
    expect(attach).toHaveAccessibleDescription(expect.stringContaining('Up to 10 files'));
    fireEvent.click(attach);
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });
});
