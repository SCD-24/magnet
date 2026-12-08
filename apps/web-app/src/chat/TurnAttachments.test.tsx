import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import { saveFile } from '../files/download';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { AttachmentRef } from '../messageInput';
import { SharedImageProvider } from './sharedImageContext';
import { TurnAttachments } from './TurnAttachments';

jest.mock('../files/download', () => ({ saveFile: jest.fn() }));

const ref = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({
  path: 'uploads/T/01JAAAAAAAAAAAAAAAAAAAAAAA-a.png',
  version: 1,
  sha256: 'a'.repeat(64),
  name: 'a.png',
  mediaType: 'image/png',
  size: 5,
  ...over,
});
const fileOf = (type: string) => ({ blob: new Blob(['x'], { type }), name: 'a.bin' });

let download: jest.Mock;
let createUrl: jest.Mock;

function renderRefs(attachments: AttachmentRef[], provided = true): HTMLElement {
  const api = { downloadSharedFile: download } as unknown as SharedFilesApi;
  const list = <TurnAttachments attachments={attachments} />;
  return render(
    provided ? (
      <SharedImageProvider value={{ api, openFiles: jest.fn() }}>{list}</SharedImageProvider>
    ) : (
      list
    ),
  ).container;
}

beforeEach(() => {
  jest.useFakeTimers();
  download = jest.fn().mockResolvedValue(fileOf('image/png'));
  createUrl = jest.fn(() => 'blob:att-1');
  URL.createObjectURL = createUrl;
  URL.revokeObjectURL = jest.fn();
  jest.mocked(saveFile).mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('TurnAttachments', () => {
  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])(
    'shows %s as a thumbnail',
    async (type) => {
      download.mockResolvedValue(fileOf(type));
      renderRefs([ref({ mediaType: type })]);
      const img = await screen.findByRole('img', { name: 'a.png' });
      expect(img).toHaveAttribute('src', 'blob:att-1');
      expect(screen.getByRole('list', { name: 'Attachments' })).toBeInTheDocument();
    },
  );

  it.each(['image/svg+xml', 'text/html', 'application/pdf', '', 'image/x-unknown'])(
    'gives %j a download chip, no img and no blob',
    async (type) => {
      download.mockResolvedValue(fileOf(type));
      const root = renderRefs([ref({ mediaType: type, name: 'x.bin' })]);
      const chip = screen.getByRole('button', { name: 'x.bin' });
      expect(root.querySelector('img')).toBeNull();
      expect(download).not.toHaveBeenCalled();
      fireEvent.click(chip);
      await waitFor(() => expect(saveFile).toHaveBeenCalledWith(fileOf(type)));
      expect(createUrl).not.toHaveBeenCalled();
      expect(root.querySelector('a')).toBeNull();
    },
  );

  it('gives a chip when the ref says png but the bytes are html', async () => {
    download.mockResolvedValue(fileOf('text/html'));
    const root = renderRefs([ref()]);
    await waitFor(() => expect(download).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: 'a.png' })).toBeInTheDocument();
    expect(root.querySelector('img')).toBeNull();
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('gives a chip when the ref says html even though the bytes are png', () => {
    const root = renderRefs([ref({ mediaType: 'text/html' })]);
    expect(root.querySelector('img')).toBeNull();
    expect(download).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('renders a name with markup as text only', () => {
    const name = '<img src=x onerror=alert(1)>"><a href="javascript:1">.pdf';
    const root = renderRefs([ref({ name, mediaType: 'application/pdf' })]);
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('a')).toBeNull();
    expect(root.querySelector('[href]')).toBeNull();
  });

  it('strips bidi and control characters from the shown name', () => {
    renderRefs([ref({ name: 'evil‮fdp.exe\u0007', mediaType: 'application/pdf' })]);
    expect(screen.getByRole('button', { name: 'evilfdp.exe' })).toBeInTheDocument();
  });

  it('falls back to a chip when the fetch fails, without retrying a deleted upload', async () => {
    download.mockRejectedValue(new ApiError(404, 'not_found'));
    const root = renderRefs([ref()]);
    expect(await screen.findByRole('button', { name: 'a.png' })).toBeInTheDocument();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(download).toHaveBeenCalledTimes(1);
    expect(root.querySelector('img')).toBeNull();
  });

  it('uses generic alt text for an empty name', async () => {
    renderRefs([ref({ name: '' })]);
    expect(await screen.findByRole('img', { name: 'Attached image' })).toBeInTheDocument();
  });

  it('makes the thumbnail and the chip focusable buttons; only the chip downloads', async () => {
    renderRefs([ref(), ref({ name: 'b.pdf', mediaType: 'application/pdf', path: 'uploads/T/b' })]);
    const thumb = await screen.findByRole('button', { name: 'View image: a.png' });
    const chip = screen.getByRole('button', { name: 'b.pdf' });
    for (const button of [thumb, chip]) {
      expect(button).toHaveAttribute('type', 'button');
      button.focus();
      expect(button).toHaveFocus();
    }
    fireEvent.click(thumb);
    expect(saveFile).not.toHaveBeenCalled();
    fireEvent.click(chip);
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
  });

  it('shows only the names, without buttons, when there is no client', () => {
    const root = renderRefs([ref()], false);
    expect(root.querySelector('button')).toBeNull();
    expect(screen.getByText('a.png')).toBeInTheDocument();
  });

  it('says so when a download fails', async () => {
    download.mockRejectedValue(new ApiError(500, 'unknown'));
    renderRefs([ref({ mediaType: 'application/pdf' })]);
    fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Download failed');
  });
});
