import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { saveFile } from '../files/download';
import type { AttachmentRef } from '../messageInput';
import type { SharedFilesApi } from '../sharedFilesApi';
import { Markdown } from './Markdown';
import { SharedImageProvider } from './sharedImageContext';
import { TurnAttachments } from './TurnAttachments';

jest.mock('../files/download', () => ({ saveFile: jest.fn() }));

const ref = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({
  path: 'uploads/T/01JAAAAAAAAAAAAAAAAAAAAAAA-shot.png',
  version: 1,
  sha256: 'a'.repeat(64),
  name: 'shot.png',
  mediaType: 'image/png',
  size: 5,
  ...over,
});
const pdf = ref({ name: 'report.pdf', mediaType: 'application/pdf', path: 'uploads/T/report' });

let download: jest.Mock;
let showModal: jest.Mock;
let anchorClicks: jest.SpyInstance;

/** jsdom has no modal <dialog>: stand in for the browser's open/close and its close event. */
function installDialog(): void {
  showModal = jest.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

function renderWith(node: React.ReactElement): void {
  const api = { downloadSharedFile: download } as unknown as SharedFilesApi;
  render(<SharedImageProvider value={{ api, openFiles: jest.fn() }}>{node}</SharedImageProvider>);
}

const thumbnail = (name = 'shot.png') =>
  screen.findByRole('button', { name: `View image: ${name}` });
const viewer = () => screen.queryByRole('dialog', { name: 'Image preview: shot.png' });

beforeEach(() => {
  installDialog();
  download = jest.fn().mockResolvedValue({
    blob: new Blob(['x'], { type: 'image/png' }),
    name: 'shot.png',
  });
  URL.createObjectURL = jest.fn(() => 'blob:shot-1');
  URL.revokeObjectURL = jest.fn();
  jest.mocked(saveFile).mockClear();
  anchorClicks = jest.spyOn(HTMLAnchorElement.prototype, 'click');
});

afterEach(() => {
  anchorClicks.mockRestore();
  document.body.style.overflow = '';
});

describe('image viewer for chat attachments', () => {
  it('opens the picture in a modal on click, without downloading or navigating', async () => {
    renderWith(<TurnAttachments attachments={[ref()]} />);
    const trigger = await thumbnail();
    expect(viewer()).toBeNull();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Image preview: shot.png' });
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector('img')).toHaveAttribute('src', 'blob:shot-1');
    expect(screen.getByText('shot.png', { selector: '.image-viewer-name' })).toBeInTheDocument();
    expect(saveFile).not.toHaveBeenCalled();
    expect(anchorClicks).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('opens from the keyboard: the thumbnail is a focusable button', async () => {
    renderWith(<TurnAttachments attachments={[ref()]} />);
    const trigger = await thumbnail();
    expect(trigger.tagName).toBe('BUTTON');
    trigger.focus();
    expect(trigger).toHaveFocus();
    // A button turns Enter and Space into a click; the click is what opens the viewer.
    fireEvent.click(trigger);
    expect(viewer()).toBeInTheDocument();
  });

  it('moves focus to Close, locks body scroll, and undoes both on close', async () => {
    document.body.style.overflow = 'auto';
    renderWith(<TurnAttachments attachments={[ref()]} />);
    const trigger = await thumbnail();
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(viewer()).toBeNull();
    expect(trigger).toHaveFocus();
    expect(document.body.style.overflow).toBe('auto');
  });

  it('gives Download the original name and the picture, and Open in new tab safely', async () => {
    renderWith(<TurnAttachments attachments={[ref()]} />);
    fireEvent.click(await thumbnail());
    const save = screen.getByRole('link', { name: 'Download' });
    expect(save).toHaveAttribute('href', 'blob:shot-1');
    expect(save).toHaveAttribute('download', 'shot.png');
    const tab = screen.getByRole('link', { name: 'Open in new tab' });
    expect(tab).toHaveAttribute('href', 'blob:shot-1');
    expect(tab).toHaveAttribute('target', '_blank');
    expect(tab).toHaveAttribute('rel', 'noopener noreferrer');
    expect(tab).not.toHaveAttribute('download');
  });

  it('closes on Escape and returns focus to the thumbnail', async () => {
    const onKey = jest.fn();
    document.addEventListener('keydown', onKey);
    renderWith(<TurnAttachments attachments={[ref()]} />);
    const trigger = await thumbnail();
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), { key: 'Escape' });
    document.removeEventListener('keydown', onKey);
    expect(viewer()).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onKey).not.toHaveBeenCalled();
  });

  it('closes when the browser closes the dialog itself (cancel, back gesture)', async () => {
    renderWith(<TurnAttachments attachments={[ref()]} />);
    fireEvent.click(await thumbnail());
    fireEvent(viewer() as HTMLElement, new Event('close'));
    expect(viewer()).toBeNull();
  });

  it('closes on a click outside the picture but not on the picture or the bar', async () => {
    renderWith(<TurnAttachments attachments={[ref()]} />);
    fireEvent.click(await thumbnail());
    const dialog = viewer() as HTMLElement;
    fireEvent.click(dialog.querySelector('img') as HTMLElement);
    fireEvent.click(dialog.querySelector('.image-viewer-bar') as HTMLElement);
    expect(viewer()).toBeInTheDocument();
    fireEvent.click(dialog.querySelector('.image-viewer-stage') as HTMLElement);
    expect(viewer()).toBeNull();
    fireEvent.click(await thumbnail());
    fireEvent.click(viewer() as HTMLElement);
    expect(viewer()).toBeNull();
  });

  it('opens an agent-sent /shared image in the viewer too, named by its file', async () => {
    renderWith(<Markdown text="![the chart](/shared/out/chart.png)" />);
    const trigger = await screen.findByRole('button', { name: 'View image: the chart' });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Image preview: chart.png' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'chart.png');
    expect(saveFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(trigger).toHaveFocus();
  });

  it('keeps downloading a non-image attachment when its chip is clicked', async () => {
    download.mockResolvedValue({
      blob: new Blob(['x'], { type: 'application/pdf' }),
      name: 'r.pdf',
    });
    renderWith(<TurnAttachments attachments={[pdf]} />);
    fireEvent.click(screen.getByRole('button', { name: 'report.pdf' }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(showModal).not.toHaveBeenCalled();
  });
});
