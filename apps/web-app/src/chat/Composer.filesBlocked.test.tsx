import { act, fireEvent, renderHook, screen } from '@testing-library/react';
import { createRegistry } from './commands/registry';
import { FILES_BLOCKED_MIN_MS, filesBlockedText, useFilesBlock } from './filesBlock';
import {
  area,
  png,
  renderTray,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
} from './composerAttachments-harness';
import type { ComposerCommands } from './commands/composerCommands';

const REFUSAL = "Can't add files while /fork is running. Add them once the new chat opens.";

function commandsOf(leaving?: string): ComposerCommands {
  return { surface: 'chat', registry: createRegistry([]), execute: jest.fn(), leaving };
}

function boxOf(container: HTMLElement): HTMLElement {
  return container.querySelector('.composer-box') as HTMLElement;
}

describe('Composer while a command that opens another chat runs', () => {
  beforeEach(resetAttachmentMocks);

  it('words the refusal for the running command', () => {
    expect(filesBlockedText('fork')).toBe(REFUSAL);
    expect(filesBlockedText('rewind')).toContain('/rewind');
  });

  it('refuses a drop: no file, the browser still told not to open it, and the reason shown', async () => {
    const { container } = renderTray({ commands: commandsOf('fork') });
    const dataTransfer = { types: ['Files'], files: [png('a.png')], dropEffect: 'copy' };
    const box = boxOf(container);
    fireEvent.dragEnter(box, { dataTransfer });
    expect(box).not.toHaveClass('composer-box-dragging');
    fireEvent.dragOver(box, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe('none');
    const notPrevented = fireEvent.drop(box, { dataTransfer });
    await settle();
    expect(notPrevented).toBe(false);
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
  });

  it('says why on drag enter: the browser fires dragleave, not drop, over a refused target', async () => {
    const { container } = renderTray({ commands: commandsOf('fork') });
    const dataTransfer = { types: ['Files'], files: [png('a.png')], dropEffect: 'copy' };
    const box = boxOf(container);
    fireEvent.dragEnter(box, { dataTransfer });
    fireEvent.dragOver(box, { dataTransfer });
    fireEvent.dragLeave(box, { dataTransfer });
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('does not repeat the refusal when the drag crosses child elements', async () => {
    const { container } = renderTray({ commands: commandsOf('fork') });
    const dataTransfer = { types: ['Files'], files: [png('a.png')], dropEffect: 'copy' };
    const box = boxOf(container);
    fireEvent.dragEnter(box, { dataTransfer });
    const first = screen.getByRole('alert').textContent;
    const id = screen.getByRole('alert').id;
    fireEvent.dragEnter(box, { dataTransfer });
    fireEvent.dragLeave(box, { dataTransfer });
    await settle();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(first ?? '');
    expect(screen.getByRole('alert').id).toBe(id);
  });

  it('keeps the text of a paste that has text and a file, and refuses the file', async () => {
    renderTray({ commands: commandsOf('rewind') });
    const rich = { types: ['Files', 'text/plain'], files: [png()] };
    const prevented = !fireEvent.paste(area(), { clipboardData: rich });
    await settle();
    expect(prevented).toBe(false);
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent("Can't add files while /rewind is running");
  });

  it('refuses a pasted file but not pasted text', async () => {
    renderTray({ commands: commandsOf('rewind') });
    const files = { types: ['Files'], files: [png()] };
    const prevented = !fireEvent.paste(area(), { clipboardData: files });
    await settle();
    expect(prevented).toBe(true);
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent("Can't add files while /rewind is running");
  });

  it('keeps Attach focusable but aria-disabled; activating it refuses and opens no picker', () => {
    const click = jest.spyOn(HTMLInputElement.prototype, 'click').mockImplementation();
    renderTray({ commands: commandsOf('archive') });
    const attach = screen.getByRole('button', { name: 'Attach files' });
    expect(attach).toHaveAttribute('aria-disabled', 'true');
    expect(attach).not.toBeDisabled();
    fireEvent.click(attach);
    expect(click).not.toHaveBeenCalled();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('while /archive is running');
    expect(attach.getAttribute('aria-describedby')).toContain(alert.id);
    click.mockRestore();
  });

  it('accepts files, with no aria-disabled, when no command is leaving', async () => {
    const { container } = renderTray({ commands: commandsOf(undefined) });
    expect(screen.getByRole('button', { name: 'Attach files' })).not.toHaveAttribute(
      'aria-disabled',
    );
    fireEvent.drop(boxOf(container), { dataTransfer: { types: ['Files'], files: [png('b.png')] } });
    await settle();
    expect(trayNames()).toEqual(['b.png']);
  });
});

describe('useFilesBlock', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function setup(command: string | undefined) {
    return renderHook(({ now }: { now: string | undefined }) => useFilesBlock(now), {
      initialProps: { now: command },
    });
  }

  it('says nothing and takes nothing when no command is leaving', () => {
    const view = setup(undefined);
    act(() => view.result.current.refuse());
    expect(view.result.current.note).toBeUndefined();
  });

  it('keeps the message while the command runs, however long', () => {
    const view = setup('fork');
    act(() => view.result.current.refuse());
    act(() => jest.advanceTimersByTime(FILES_BLOCKED_MIN_MS * 4));
    expect(view.result.current.note?.text).toBe(REFUSAL);
  });

  it('keeps it 5 s after it appeared when the command ended at once, then removes it', () => {
    const view = setup('fork');
    act(() => view.result.current.refuse());
    act(() => jest.advanceTimersByTime(300));
    view.rerender({ now: undefined });
    act(() => jest.advanceTimersByTime(FILES_BLOCKED_MIN_MS - 301));
    expect(view.result.current.note).toBeDefined();
    act(() => jest.advanceTimersByTime(2));
    expect(view.result.current.note).toBeUndefined();
  });

  it('announces each refusal again with a new id, and typing dismisses it', () => {
    const view = setup('fork');
    act(() => view.result.current.refuse());
    const first = view.result.current.note?.id;
    act(() => view.result.current.refuse());
    expect(view.result.current.note?.id).not.toBe(first);
    act(() => view.result.current.dismiss());
    expect(view.result.current.note).toBeUndefined();
  });
});
