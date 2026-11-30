import { fireEvent, screen } from '@testing-library/react';
import {
  area,
  type,
  MIB,
  png,
  uploadMock,
  onUnauthorized,
  renderTray,
  settle,
  send,
  trayNames,
  pick,
  resetAttachmentMocks,
} from './composerAttachments-harness';
import type { CommandRun, ComposerIO } from './commands/composerCommands';
import { createRegistry } from './commands/registry';

describe('Composer long text pastes', () => {
  const TOO_BIG =
    'That paste is over 1 MB of text. The agent could not read it. Paste a smaller part.';
  const CHIP = 'pasted-text-20250102-030405.txt';
  const long = 'p'.repeat(1000);

  /** Pastes text; true when the textarea was left to insert it. */
  function paste(text: string): boolean {
    const clipboardData = { types: ['text/plain'], files: [], getData: () => text };
    return fireEvent.paste(area(), { clipboardData });
  }
  const status = () => screen.getByRole('status');

  beforeEach(() => {
    resetAttachmentMocks();
    jest.useFakeTimers({ now: new Date(2025, 0, 2, 3, 4, 5) });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['a 999-character paste over the limit', 8000, 999, true],
    ['a 1,000-character paste over the limit', 8000, 1000, false],
    ['draft plus paste of exactly 8,000', 7000, 1000, true],
    ['draft plus paste of 8,001', 7001, 1000, false],
  ])('handles %s', async (_name, draft, length, inserted) => {
    renderTray();
    type('d'.repeat(draft));
    expect(paste('p'.repeat(length))).toBe(inserted);
    await settle();
    expect(uploadMock).toHaveBeenCalledTimes(inserted ? 0 : 1);
    expect(area().value).toBe('d'.repeat(draft));
  });

  it('does not count the selection the paste replaces', () => {
    renderTray();
    type('d'.repeat(7500));
    area().setSelectionRange(0, 500);
    expect(paste(long)).toBe(true);
    area().setSelectionRange(0, 499);
    expect(paste(long)).toBe(false);
  });

  it('sends the chip alone as a plain-text paste reference and announces it', async () => {
    const { onSend } = renderTray();
    const text = 'line\r\n'.repeat(2000);
    expect(paste(text)).toBe(false);
    await settle();
    expect(trayNames()).toEqual([CHIP]);
    expect(status()).toHaveTextContent(`Long paste added as the file ${CHIP}.`);
    const file = uploadMock.mock.calls[0]?.[1] as File;
    expect([file.type, file.size]).toEqual(['text/plain', text.length]);
    fireEvent.click(send());
    expect(onSend).toHaveBeenCalledWith('', [
      expect.objectContaining({ name: CHIP, mediaType: 'text/plain', source: 'paste' }),
    ]);
    expect(status()).toHaveTextContent('');
  });

  it('keeps the typed text and gives pastes of the same second their own names', async () => {
    const { onSend } = renderTray();
    type('  see this  ');
    paste('p'.repeat(8000));
    paste('q'.repeat(8000));
    await settle();
    expect(area().value).toBe('  see this  ');
    expect(trayNames()).toEqual([CHIP, 'pasted-text-20250102-030405-2.txt']);
    fireEvent.click(send());
    expect(onSend.mock.calls[0]?.[0]).toBe('see this');
  });

  it.each([
    ['while the command was being typed', ['type', 'paste'], 1],
    ['before the command was typed', ['paste', 'type'], 0],
  ])('tells a command about a long paste added %s', async (_name, steps, commandPastes) => {
    const goal = { name: 'goal', argsHint: '[text]', description: 'Goal', run: jest.fn() };
    const execute = jest.fn<void, [CommandRun]>();
    const connect = jest.fn<void, [ComposerIO]>();
    const registry = createRegistry([{ ...goal, surfaces: ['chat'] }]);
    renderTray({ commands: { surface: 'chat', registry, execute, connect } });
    for (const step of steps) {
      if (step === 'type') type('/goal fix:');
      else paste('p'.repeat(8001));
    }
    await settle();
    fireEvent.click(send());
    const counts = { files: 1, commandPastes };
    expect(execute.mock.calls[0]?.[0].io.attached()).toEqual(counts);
    expect(connect.mock.lastCall?.[0].attached()).toEqual(counts);
  });

  it('does not mark a picked text file as a paste', async () => {
    const { onSend } = renderTray();
    await pick(new File(['x'], CHIP, { type: 'text/plain' }));
    fireEvent.click(send());
    expect(onSend.mock.calls[0]?.[1]?.[0]).not.toHaveProperty('source');
  });

  it.each([
    ['one byte over', 'a'.repeat(MIB + 1)],
    ['multi-byte text over in bytes only', '\u20ac'.repeat(Math.floor(MIB / 3) + 1)],
  ])('refuses a paste %s and leaves the draft', (_name, text) => {
    renderTray();
    type('draft');
    expect(paste(text)).toBe(false);
    expect(screen.getByRole('alert')).toHaveTextContent(TOO_BIG);
    expect(area().value).toBe('draft');
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('takes a paste of exactly 1 MiB', async () => {
    renderTray();
    paste('a'.repeat(MIB));
    await settle();
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['there is no attachment target', { attachments: undefined }, 'cannot be attached here'],
    ['the thread id is unknown', { attachments: { onUnauthorized } }, 'not ready for files'],
  ])('pastes normally and says why when %s', (_name, props, reason) => {
    renderTray(props);
    expect(paste('p'.repeat(8001))).toBe(true);
    expect(status()).toHaveTextContent(reason);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('pastes normally and says why when ten files are attached', async () => {
    renderTray();
    await pick(...Array.from({ length: 10 }, (_, i) => png(`${String(i)}.png`)));
    await settle();
    expect(paste('p'.repeat(8001))).toBe(true);
    expect(status()).toHaveTextContent('Only 10 files fit in one message');
    expect(uploadMock).toHaveBeenCalledTimes(10);
  });
});
