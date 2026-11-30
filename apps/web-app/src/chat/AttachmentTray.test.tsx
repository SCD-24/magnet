import { act, fireEvent, screen } from '@testing-library/react';
import {
  area,
  uploadMock,
  deleteMock,
  rowFor,
  renderTray,
  settle,
  pick,
  png,
  resetAttachmentMocks,
} from './composerAttachments-harness';
import { pasteLabel } from './PasteViewer';

const LINES = 210;
const TEXT = '<b>bold</b>\n'.repeat(LINES - 1) + 'x'.repeat(9820);
const LABEL = 'Pasted text, 12,328 characters, 210 lines';

function paste(text = TEXT): void {
  const clipboardData = { types: ['text/plain'], files: [], getData: () => text };
  fireEvent.paste(area(), { clipboardData });
}
const view = () => screen.getByRole('button', { name: `View ${LABEL}` });
const remove = () => screen.getByRole('button', { name: /^Remove / });
/** Activates a focused native button as Enter does; jsdom does not synthesise the click. */
function press(button: HTMLElement): void {
  button.focus();
  fireEvent.click(button, { detail: 0 });
}
const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

describe('paste chips', () => {
  beforeEach(resetAttachmentMocks);

  it('names the chip by its size, singular for one line, and announces it', async () => {
    renderTray();
    paste();
    await settle();
    expect(screen.getByRole('listitem', { name: LABEL })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Long paste added as the file');
    expect(pasteLabel({ text: 'a', characters: 1, lines: 1 })).toBe(
      'Pasted text, 1 character, 1 line',
    );
  });

  it('shows the text as plain text, traps Tab, and Escape returns to the chip alone', async () => {
    const outer = jest.fn();
    document.addEventListener('keydown', outer);
    const { onSend } = renderTray();
    paste();
    await settle();
    press(view());
    const box = screen.getByRole('textbox', { name: LABEL });
    expect(screen.getByRole('dialog', { name: 'Pasted text' })).toContainElement(box);
    expect(box).toHaveValue(TEXT);
    expect(box).toHaveAttribute('readonly');
    expect(document.querySelector('b')).toBeNull();
    box.focus();
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    outer.mockClear();
    escape();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view()).toHaveFocus();
    expect(outer).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outer);
  });

  it('can be viewed while uploading and after', async () => {
    let finish = (): void => undefined;
    uploadMock.mockImplementation(
      (threadId: string, file: File) =>
        new Promise((resolve) => {
          finish = () => resolve(rowFor(file, threadId));
        }),
    );
    renderTray();
    paste();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    press(view());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => finish());
    expect(screen.getByRole('textbox', { name: LABEL })).toHaveValue(TEXT);
    escape();
    expect(view()).toHaveFocus();
  });

  it('stays readable when the upload fails, then focuses the message box', async () => {
    let fail = (): void => undefined;
    uploadMock.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error('nope'));
        }),
    );
    renderTray();
    paste();
    press(view());
    await act(async () => fail());
    expect(screen.getByRole('textbox', { name: LABEL })).toHaveValue(TEXT);
    escape();
    expect(area()).toHaveFocus();
  });

  it('returns focus to the message box on Remove', async () => {
    renderTray();
    paste();
    await settle();
    press(remove());
    expect(area()).toHaveFocus();
    expect(screen.queryByRole('listitem', { name: LABEL })).toBeNull();
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it('leaves other chips without View or a focus move', async () => {
    renderTray();
    await pick(png());
    expect(screen.queryByRole('button', { name: /^View / })).toBeNull();
    press(remove());
    expect(area()).not.toHaveFocus();
  });
});
