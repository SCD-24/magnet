import { fireEvent, render, screen } from '@testing-library/react';
import { Composer } from './Composer';
import type { CommandRun } from './commands/composerCommands';
import { createRegistry } from './commands/registry';
import type { SlashCommand } from './commands/types';
import {
  area,
  type,
  renderTray,
  resetAttachmentMocks,
  settle,
  trayNames,
  uploadMock,
} from './composerAttachments-harness';

describe('Composer slash commands', () => {
  const run = jest.fn();
  const help: SlashCommand = {
    name: 'help',
    surfaces: ['chat'],
    description: 'List commands',
    run,
  };
  const hello: SlashCommand = {
    name: 'hello',
    aliases: ['hi'],
    surfaces: ['chat'],
    argsHint: '[@handle]',
    description: 'Greet',
    run,
  };
  const rename: SlashCommand = {
    name: 'rename',
    surfaces: ['chat', 'room'],
    argsHint: '<name>',
    description: 'Rename',
    run,
  };
  const roomOnly: SlashCommand = { name: 'members', surfaces: ['room'], description: 'List', run };
  const registry = createRegistry([help, hello, rename, roomOnly]);

  function setup(extra: { onSendNow?: jest.Mock } = {}) {
    const execute = jest.fn<void, [CommandRun]>();
    const onSend = jest.fn();
    const commands = { surface: 'chat' as const, registry, execute };
    render(<Composer busy={false} onSend={onSend} commands={commands} {...extra} />);
    const ran = (): string[] =>
      execute.mock.calls.map(([call]) =>
        call.resolution.kind === 'command'
          ? call.resolution.command.name
          : `?${call.resolution.name}`,
      );
    return { execute, onSend, ran };
  }

  const options = () => screen.queryAllByRole('option').map((option) => option.textContent);
  const key = (name: string, init: object = {}) =>
    fireEvent.keyDown(area(), { key: name, ...init });

  it("opens on '/' with the surface's commands and filters by name and alias", () => {
    setup();
    type('/');
    expect(screen.getByRole('listbox', { name: 'Commands' })).toBeInTheDocument();
    expect(options()).toEqual([
      '/helpList commands',
      '/hello [@handle] (also /hi)Greet',
      '/rename <name>Rename',
    ]);
    expect(area()).toHaveAttribute('aria-controls', 'composer-commands');
    expect(area()).toHaveAttribute('aria-activedescendant', 'composer-commands-0');
    type('/hi');
    expect(options()).toEqual(['/hello [@handle] (also /hi)Greet']);
    type('/help me');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('moves with the arrows, runs the pick on Enter and never posts', () => {
    const { onSend, ran } = setup();
    type('/hel');
    key('ArrowDown');
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    key('Enter');
    expect(ran()).toEqual(['hello']);
    expect(onSend).not.toHaveBeenCalled();
    expect(area().value).toBe('');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('completes the name on Tab, and on Enter for a command that needs arguments', () => {
    const { ran } = setup();
    type('/he');
    key('Tab');
    expect(area().value).toBe('/help ');
    expect(screen.queryByRole('listbox')).toBeNull();
    type('/ren');
    key('Enter');
    expect(area().value).toBe('/rename ');
    expect(ran()).toEqual([]);
  });

  it("never offers commands for a '/' typed in front of a draft, so no text is lost", () => {
    const { ran, onSend } = setup();
    const draft = '/hello team, plan the week';
    fireEvent.change(area(), { target: { value: draft, selectionStart: 1, selectionEnd: 1 } });
    expect(screen.queryByRole('listbox')).toBeNull();
    key('Tab');
    expect(area().value).toBe(draft);
    key('Enter', { shiftKey: true });
    expect(ran()).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    expect(area().value).toBe(draft);
  });

  it('lets Shift+Enter and Shift+Tab through while the list is open', () => {
    const { ran } = setup();
    type('/he');
    expect(key('Enter', { shiftKey: true })).toBe(true);
    expect(key('Tab', { shiftKey: true })).toBe(true);
    expect(ran()).toEqual([]);
    expect(area().value).toBe('/he');
  });

  it('closes when the draft is replaced from outside, e.g. by an example prompt', () => {
    const execute = jest.fn<void, [CommandRun]>();
    const commands = { surface: 'chat' as const, registry, execute };
    const view = (text: string, nonce: number) => (
      <Composer busy={false} onSend={jest.fn()} commands={commands} draft={{ text, nonce }} />
    );
    const { rerender } = render(view('', 0));
    type('/');
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    rerender(view('Summarise this thread', 1));
    expect(screen.queryByRole('listbox')).toBeNull();
    key('Enter');
    expect(execute).not.toHaveBeenCalled();
  });

  it('closes on Escape, then Enter sends the typed command', () => {
    const { execute, ran } = setup();
    type('/help');
    key('Escape');
    expect(screen.queryByRole('listbox')).toBeNull();
    key('Enter');
    expect(ran()).toEqual(['help']);
    expect(execute.mock.calls[0][0].text).toBe('/help');
  });

  it('runs a clicked option', () => {
    const { ran } = setup();
    type('/');
    fireEvent.mouseDown(screen.getByRole('option', { name: /\/help/ }));
    expect(ran()).toEqual(['help']);
  });

  it('runs a command with arguments from Send, and posts nothing', () => {
    const { execute, onSend } = setup();
    type('/rename  New name ');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const [[call]] = execute.mock.calls;
    expect(call.resolution).toMatchObject({ kind: 'command', args: { text: 'New name' } });
    expect(onSend).not.toHaveBeenCalled();
    expect(area().value).toBe('');
  });

  it('reports an unknown or other-surface command and keeps the draft to correct', () => {
    const { onSend, ran } = setup();
    type('/members');
    key('Enter');
    expect(ran()).toEqual(['?members']);
    expect(area().value).toBe('/members');
    expect(onSend).not.toHaveBeenCalled();
  });

  it("posts '//text' as one literal '/'", () => {
    const { onSend, execute } = setup();
    type('//help');
    expect(screen.queryByRole('listbox')).toBeNull();
    key('Enter');
    expect(onSend).toHaveBeenCalledWith('/help');
    expect(execute).not.toHaveBeenCalled();
  });

  it('runs a command from Send now (Ctrl+Enter) without stopping the agent', () => {
    const onSendNow = jest.fn().mockResolvedValue(true);
    const { ran } = setup({ onSendNow });
    type('/rename x');
    key('Enter', { ctrlKey: true });
    fireEvent.change(area(), { target: { value: '/help x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(ran()).toEqual(['rename', 'help']);
    expect(onSendNow).not.toHaveBeenCalled();
  });

  it('lets a command set the composer text after it was cleared', () => {
    const { execute } = setup();
    execute.mockImplementation(({ io }) => io.setText('/rename '));
    type('/help');
    key('Enter');
    expect(area().value).toBe('/rename ');
    expect(area()).toHaveFocus();
  });

  it('does not run an over-limit draft as a command and says why', () => {
    const { execute, onSend } = setup();
    type('/rename ' + 'x'.repeat(8000));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    key('Escape');
    key('Enter');
    expect(execute).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(area()).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('Composer slash commands with pasted text', () => {
  const execute = jest.fn<void, [CommandRun]>();
  const help: SlashCommand = {
    name: 'help',
    surfaces: ['chat'],
    description: 'Help',
    run: jest.fn(),
  };
  const commands = { surface: 'chat' as const, registry: createRegistry([help]), execute };
  const paste = (text: string): boolean =>
    fireEvent.paste(area(), {
      clipboardData: { types: ['text/plain'], files: [], getData: () => text },
    });

  beforeEach(() => {
    resetAttachmentMocks();
    execute.mockReset();
  });

  it('posts a long paste that starts with a slash as a file, never as a command', async () => {
    const { onSend } = renderTray({ commands });
    expect(paste('/help ' + 'p'.repeat(9000))).toBe(false);
    await settle();
    expect(area().value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(execute).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ source: 'paste' })]);
  });

  it('runs a typed command and keeps the pasted file for the next message', async () => {
    const { onSend } = renderTray({ commands });
    paste('p'.repeat(9000));
    await settle();
    type('/help');
    fireEvent.keyDown(area(), { key: 'Escape' });
    fireEvent.keyDown(area(), { key: 'Enter' });
    expect(execute.mock.calls[0]?.[0].text).toBe('/help');
    expect(onSend).not.toHaveBeenCalled();
    expect(trayNames()).toHaveLength(1);
    expect(uploadMock).toHaveBeenCalledTimes(1);
    type('now');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledWith('now', [expect.objectContaining({ source: 'paste' })]);
  });
});
