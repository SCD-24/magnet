import { act, fireEvent, screen } from '@testing-library/react';
import { FILES_BLOCKED_MIN_MS } from './filesBlock';
import {
  png,
  renderTray,
  resetAttachmentMocks,
  settle,
  uploadMock,
} from './composerAttachments-harness';

const REASON = 'This chat is archived. Start a new chat to continue.';
const files = () => ({ types: ['Files'], files: [png('a.png')], dropEffect: 'copy' });

function boxOf(container: HTMLElement): HTMLElement {
  return container.querySelector('.composer-box') as HTMLElement;
}

describe('Composer that is disabled and is sent files (#1259)', () => {
  beforeEach(resetAttachmentMocks);

  it('says why on drag enter, with the placeholder reason, and shows no overlay', () => {
    const { container } = renderTray({ disabled: true, disabledReason: REASON });
    const box = boxOf(container);
    fireEvent.dragEnter(box, { dataTransfer: files() });
    expect(screen.getByRole('alert')).toHaveTextContent(`Can't add files here. ${REASON}`);
    expect(box).not.toHaveClass('composer-box-dragging');
    expect(container.querySelector('.chat-drop-overlay')).toBeNull();
  });

  it('shows the not-allowed cursor over the box', () => {
    const { container } = renderTray({ disabled: true, disabledReason: REASON });
    const dataTransfer = files();
    fireEvent.dragOver(boxOf(container), { dataTransfer });
    expect(dataTransfer.dropEffect).toBe('none');
  });

  it('refuses a drop: nothing attached, the browser told not to open it, the reason shown', async () => {
    const { container } = renderTray({ disabled: true, disabledReason: REASON });
    const notPrevented = fireEvent.drop(boxOf(container), { dataTransfer: files() });
    await settle();
    expect(notPrevented).toBe(false);
    expect(uploadMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('list', { name: 'Attached files' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(`Can't add files here. ${REASON}`);
  });

  it('gives only the lead sentence when the composer has no reason', () => {
    const { container } = renderTray({ disabled: true });
    fireEvent.dragEnter(boxOf(container), { dataTransfer: files() });
    expect(screen.getByRole('alert').textContent).toBe("Can't add files here.");
  });

  it('removes the note after 5 s and says it again, as a new alert, on the next drag', () => {
    jest.useFakeTimers();
    try {
      const { container } = renderTray({ disabled: true, disabledReason: REASON });
      const box = boxOf(container);
      fireEvent.dragEnter(box, { dataTransfer: files() });
      const first = screen.getByRole('alert');
      fireEvent.dragLeave(box, { dataTransfer: files() });
      act(() => jest.advanceTimersByTime(FILES_BLOCKED_MIN_MS - 1));
      expect(screen.queryByRole('alert')).not.toBeNull();
      act(() => jest.advanceTimersByTime(2));
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.dragEnter(box, { dataTransfer: files() });
      expect(screen.getByRole('alert')).toHaveTextContent("Can't add files here.");
      expect(screen.getByRole('alert')).not.toBe(first);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows nothing for a dragged text', () => {
    const { container } = renderTray({ disabled: true, disabledReason: REASON });
    fireEvent.dragEnter(boxOf(container), { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('leaves an enabled composer as it was: the drop attaches', async () => {
    const { container } = renderTray({ disabledReason: REASON });
    fireEvent.drop(boxOf(container), { dataTransfer: { types: ['Files'], files: [png('b.png')] } });
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(uploadMock).toHaveBeenCalled();
  });
});
