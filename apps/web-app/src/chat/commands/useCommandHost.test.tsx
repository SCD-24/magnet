import { act, renderHook } from '@testing-library/react';
import type { AttachedCounts, ComposerIO } from './composerCommands';
import { createRegistry, resolveInput } from './registry';
import type { CommandContext, SlashCommand } from './types';
import { PASTE_COMMAND_TITLE, useCommandHost, type HostBindings } from './useCommandHost';

const NO_FILES: AttachedCounts = { files: 0, commandPastes: 0 };

function fakeIO(text = '', counts = NO_FILES): ComposerIO & { text: string } {
  const io = {
    text,
    attached: () => counts,
    getText: () => io.text,
    setText: jest.fn((next: string) => {
      io.text = next;
    }),
    openFilePicker: jest.fn(() => false),
    focus: jest.fn(),
  };
  return io;
}

/** A command whose run the test settles by hand. */
function deferredCommand() {
  const runs: { ctx: CommandContext; settle: (error?: Error) => void }[] = [];
  const command: SlashCommand = {
    name: 'slow',
    surfaces: ['chat'],
    description: 'Takes a while',
    run: (ctx) =>
      new Promise<void>((resolve, reject) => {
        runs.push({ ctx, settle: (error) => (error ? reject(error) : resolve()) });
      }),
  };
  return { command, runs };
}

function setup(commands: SlashCommand[]) {
  const registry = createRegistry(commands);
  const context = jest.fn((bound: HostBindings) => ({ ...bound }) as unknown as CommandContext);
  const view = renderHook(
    ({ thread }: { thread: string | undefined }) =>
      useCommandHost({ surface: 'chat', registry, threadId: thread, context }),
    { initialProps: { thread: 'T1' as string | undefined } },
  );
  const send = (text: string, io = fakeIO()) => {
    const resolution = resolveInput(registry, text, 'chat');
    if (resolution.kind === 'message') throw new Error('not a command');
    act(() => view.result.current.composer.execute({ resolution, text, io }));
    return io;
  };
  const titles = () => view.result.current.notices.map((notice) => notice.card.title);
  const bound = (index = 0) => context.mock.calls[index][0];
  return { view, send, titles, context, bound };
}

describe('useCommandHost', () => {
  it('reports an unknown command in the thread and announces it, repeats included', () => {
    const { view, send, titles } = setup([]);
    send('/nope');
    expect(titles()).toEqual(['Unknown command /nope - type /help']);
    const first = view.result.current.announcement;
    expect(first).toBe('Unknown command /nope - type /help');
    send('/nope');
    expect(view.result.current.announcement).not.toBe(first);
    expect(view.result.current.announcement.trim()).toBe(first);
  });

  it('runs a command with the context built for its thread and shows its notices there only', () => {
    const say: SlashCommand = {
      name: 'say',
      surfaces: ['chat'],
      description: 'Says',
      run: (ctx, args) => ctx.notify({ title: args.text }),
    };
    const { view, send, titles, context } = setup([say]);
    send('/say one');
    expect(context.mock.calls[0][0].threadId).toBe('T1');
    expect(titles()).toEqual(['one']);
    view.rerender({ thread: 'T2' });
    expect(titles()).toEqual([]);
    send('/say two');
    expect(titles()).toEqual(['two']);
    view.rerender({ thread: 'T1' });
    expect(titles()).toEqual(['one']);
  });

  it('keeps a late result in the thread it started in and off the new composer', async () => {
    const { command, runs } = deferredCommand();
    const { view, send, titles, bound } = setup([command]);
    const io = send('/slow');
    expect(bound().isOpen()).toBe(true);
    view.rerender({ thread: 'T2' });
    expect(bound().isOpen()).toBe(false);
    await act(async () => {
      runs[0].ctx.notify({ title: 'done' });
      runs[0].ctx.setComposerText('late');
      runs[0].settle();
    });
    expect(titles()).toEqual([]);
    expect(view.result.current.announcement).toBe('');
    expect(io.setText).not.toHaveBeenCalled();
    view.rerender({ thread: 'T1' });
    expect(titles()).toEqual(['done']);
  });

  it('shows a failed command as an error notice and puts the draft back', async () => {
    const { command, runs } = deferredCommand();
    const { view, send } = setup([command]);
    const io = send('/slow now');
    await act(async () => runs[0].settle(new Error('Server said no')));
    expect(view.result.current.notices[0].card).toEqual({
      title: '/slow failed',
      body: 'Server said no',
      tone: 'error',
    });
    expect(io.setText).toHaveBeenCalledWith('/slow now');
  });

  it('puts the draft back when a command reports its own failure, only while it runs', async () => {
    const { command, runs } = deferredCommand();
    const { send } = setup([command]);
    const io = send('/slow goal text');
    await act(async () => {
      runs[0].ctx.notify({ title: "Couldn't set the goal", tone: 'error' });
      runs[0].settle();
    });
    expect(io.setText).toHaveBeenCalledWith('/slow goal text');
    io.text = '';
    await act(async () => runs[0].ctx.notify({ title: 'Could not load more', tone: 'error' }));
    expect(io.setText).toHaveBeenCalledTimes(1);
  });

  it('puts the draft back on a failure reported while the box is still being cleared', () => {
    const rename: SlashCommand = {
      name: 'rename',
      surfaces: ['chat'],
      description: 'Rename',
      run: (ctx) => ctx.notify({ title: 'Usage: /rename <title>', tone: 'error' }),
    };
    const { send } = setup([rename]);
    const io = send('/rename', fakeIO('/rename'));
    expect(io.setText).toHaveBeenCalledWith('/rename');
  });

  it('catches a command that throws while it runs', () => {
    const boom: SlashCommand = {
      name: 'boom',
      surfaces: ['chat'],
      description: 'Throws',
      run: () => {
        throw new Error('bad');
      },
    };
    const { send, titles } = setup([boom]);
    const io = send('/boom', fakeIO('typed meanwhile'));
    expect(titles()).toEqual(['/boom failed']);
    expect(io.setText).not.toHaveBeenCalled();
  });

  it('says the file picker is unavailable when the composer cannot attach', () => {
    const attach: SlashCommand = {
      name: 'attach',
      surfaces: ['chat'],
      description: 'Attach',
      run: (ctx) => ctx.openFilePicker(),
    };
    const { send, titles } = setup([attach]);
    const io = send('/attach');
    expect(io.openFilePicker).toHaveBeenCalled();
    expect(titles()).toEqual(['Files cannot be attached here.']);
  });

  it('refuses a free-text command a long paste was added to, keeping the draft', () => {
    const { command, runs } = deferredCommand();
    const goal = { ...command, name: 'goal', argsHint: '[text]', freeText: true };
    const { send, titles } = setup([goal]);
    const io = send('/goal fix:', fakeIO('/goal fix:', { files: 1, commandPastes: 1 }));
    expect(runs).toHaveLength(0);
    expect(titles()).toEqual([PASTE_COMMAND_TITLE]);
    expect(io.setText).toHaveBeenCalledWith('/goal fix:');
    send('/goal later', fakeIO('', { files: 1, commandPastes: 0 }));
    expect(runs).toHaveLength(1);
  });

  it('runs a command whose arguments are not free text, whatever was pasted', () => {
    const { command, runs } = deferredCommand();
    const stop = { ...command, name: 'stop', argsHint: '[@handle]' };
    const memory: SlashCommand = {
      ...command,
      name: 'memory',
      freeText: (args) => args.text.startsWith('add'),
    };
    const { send, titles } = setup([stop, memory]);
    const pasted = { files: 1, commandPastes: 1 };
    send('/stop', fakeIO('/stop', pasted));
    send('/memory list', fakeIO('/memory list', pasted));
    expect(runs).toHaveLength(2);
    send('/memory add', fakeIO('/memory add', pasted));
    expect(runs).toHaveLength(2);
    expect(titles()).toEqual([PASTE_COMMAND_TITLE]);
  });

  it('counts the files of the composer on screen, also for a run sent from elsewhere', () => {
    const { command } = deferredCommand();
    const { view, send, bound } = setup([command]);
    act(() => view.result.current.composer.connect?.(fakeIO('', { files: 2, commandPastes: 0 })));
    send('/slow');
    expect(bound().attachedFiles()).toBe(2);
  });

  it('marks the thread as leaving from begin to end, and a later mark outlives an earlier end', () => {
    const { command } = deferredCommand();
    const { view, send, bound } = setup([command]);
    send('/slow');
    expect(view.result.current.composer.leaving).toBeUndefined();
    let end = (): void => undefined;
    act(() => {
      end = bound().beginLeaving('fork');
    });
    expect(view.result.current.composer.leaving).toBe('fork');
    let later = (): void => undefined;
    act(() => {
      later = bound().beginLeaving('rewind');
    });
    act(end);
    expect(view.result.current.composer.leaving).toBe('rewind');
    act(later);
    expect(view.result.current.composer.leaving).toBeUndefined();
  });

  it('shows the leaving command only in its own thread', () => {
    const { command } = deferredCommand();
    const { view, send, bound } = setup([command]);
    send('/slow');
    act(() => {
      bound().beginLeaving('fork');
    });
    view.rerender({ thread: 'T2' });
    expect(view.result.current.composer.leaving).toBeUndefined();
    view.rerender({ thread: 'T1' });
    expect(view.result.current.composer.leaving).toBe('fork');
  });

  it('withdraws a card a run posted', async () => {
    const { command, runs } = deferredCommand();
    const { send, titles, bound } = setup([command]);
    send('/slow');
    const card = { title: 'Archive?' };
    await act(async () => runs[0].ctx.notify(card));
    act(() => bound().withdraw(card));
    expect(titles()).toEqual([]);
  });

  it('waits for the thread: no run while it loads, and the draft comes back', () => {
    const { command, runs } = deferredCommand();
    const { view, send, titles } = setup([command]);
    view.rerender({ thread: undefined });
    const io = send('/slow');
    expect(runs).toHaveLength(0);
    expect(titles()).toEqual(['This conversation is still loading. Try again in a moment.']);
    expect(io.setText).toHaveBeenCalledWith('/slow');
  });

  it('dismisses a notice and gives focus back to the composer', () => {
    const { view, send } = setup([]);
    const io = send('/nope');
    act(() => view.result.current.dismiss(view.result.current.notices[0].id));
    expect(view.result.current.notices).toEqual([]);
    expect(io.focus).toHaveBeenCalled();
  });
});
