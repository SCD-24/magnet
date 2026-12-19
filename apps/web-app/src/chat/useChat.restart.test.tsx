import { act } from '@testing-library/react';
import type { ThreadItem } from '../api';
import { RESTART_FALLBACK_TEXT, RESTART_ROUTINE_TEXT } from './computerRestartNote';
import { latestPage, reply, settle, setup } from './historyChat-harness';

const restarted = (id: string, kind: string, threadId = 'TH1'): ThreadItem => ({
  id,
  type: 'thread.computer_restarted',
  payload: { threadId, kind, sourceEventId: 'S1' },
});

const notes = (view: ReturnType<typeof setup>['view']) =>
  view.result.current.state.turns.filter((t) => t.role === 'note').map((t) => [t.id, t.text]);

describe('useChat computer restart notice on the live stream', () => {
  it('shows the note for a thread.computer_restarted frame that only the stream delivers', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E01', 'one')], null));
    const { view, handlers } = setup({ latest });
    await settle();
    act(() => handlers.current?.onEvent(restarted('E02', 'routine')));
    expect(notes(view)).toEqual([['computer-restart-E02', RESTART_ROUTINE_TEXT]]);
    expect(view.result.current.state.turns.map((t) => t.id)).toEqual([
      'E01',
      'computer-restart-E02',
    ]);
  });

  it('shows the note once when history and the stream both deliver it', async () => {
    const latest = jest
      .fn()
      .mockResolvedValue(latestPage([reply('E01', 'one'), restarted('E02', 'fallback')], null));
    const { view, handlers } = setup({ latest });
    await settle();
    act(() => handlers.current?.onEvent(restarted('E02', 'fallback')));
    expect(notes(view)).toEqual([['computer-restart-E02', RESTART_FALLBACK_TEXT]]);
  });

  it('shows the note when the stream frame came before the history page', async () => {
    const latest = jest
      .fn()
      .mockResolvedValue(latestPage([reply('E01', 'one'), restarted('E02', 'fallback')], null));
    const { view, handlers } = setup({ latest });
    act(() => handlers.current?.onEvent(restarted('E02', 'fallback')));
    await settle();
    expect(notes(view)).toEqual([['computer-restart-E02', RESTART_FALLBACK_TEXT]]);
  });

  it("ignores a frame of another thread's restart", async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E01', 'one')], null));
    const { view, handlers } = setup({ latest });
    await settle();
    act(() => handlers.current?.onEvent(restarted('E02', 'routine', 'OTHER')));
    expect(notes(view)).toEqual([]);
  });
});
