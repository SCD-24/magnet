import { act } from '@testing-library/react';
import type { Api, ThreadItem } from '../api';
import {
  latestPage,
  olderPage,
  reply,
  said,
  settle,
  setup,
  taskCreated,
  texts,
} from './historyChat-harness';

function ended(id: string, type: string, taskId: string): ThreadItem {
  const payload = { taskId, threadId: 'TH1', code: 'internal' };
  return { id, type, task_id: taskId, payload };
}

/** Opened on a window where task T1, begun before it (E01), fails (E06); older history before C1. */
async function openedOnFailure(
  window: ThreadItem[] = [reply('E05'), ended('E06', 'task.failed', 'T1')],
) {
  const latest = jest
    .fn()
    .mockResolvedValueOnce(latestPage(window, 'C1', [], [taskCreated('E01', 'T1')]));
  const before = jest.fn();
  const chat = setup({ latest, before });
  await settle();
  return chat;
}

const failures = (chat: Awaited<ReturnType<typeof openedOnFailure>>) =>
  chat.view.result.current.state.turns.filter((turn) => turn.role === 'failure');

describe('useChat tasks begun before the loaded history', () => {
  it('shows the failure card of a task that began before the window and failed in it', async () => {
    const chat = await openedOnFailure();
    expect(failures(chat)).toEqual([expect.objectContaining({ taskId: 'T1' })]);
    expect(chat.view.result.current.state).toMatchObject({ working: false, tasks: ['T1'] });
  });

  it('shows the Stopped note of a task that began before the window and was cancelled in it', async () => {
    const chat = await openedOnFailure([reply('E05'), ended('E06', 'task.cancelled', 'T1')]);
    expect(texts(chat.view)).toEqual(['E05', 'Stopped.']);
    expect(chat.view.result.current.state.working).toBe(false);
  });

  it('does not count ended tasks as known history on reconnect', async () => {
    const chat = await openedOnFailure();
    chat.latest.mockResolvedValueOnce(latestPage([taskCreated('E01', 'T1'), reply('E09')], 'C2'));
    chat.before.mockResolvedValueOnce(olderPage([reply('E07')], null));
    await act(async () => chat.handlers.current?.onReconnect());
    expect(chat.before).toHaveBeenCalledTimes(1);
    expect(texts(chat.view)).toContain('E07');
  });

  it("applies an older page's ended tasks, and keeps every task finished once all is loaded", async () => {
    const chat = await openedOnFailure();
    const older = [reply('E03'), ended('E04', 'task.failed', 'T2')];
    chat.before.mockResolvedValueOnce(olderPage(older, 'C0', [taskCreated('E02', 'T2')]));
    act(() => chat.view.result.current.previous.load());
    await settle();
    expect(failures(chat).map((turn) => turn.taskId)).toEqual(['T2', 'T1']);
    const start = [said('E00', 'question'), taskCreated('E01', 'T1'), taskCreated('E02', 'T2')];
    chat.before.mockResolvedValueOnce(olderPage(start, null));
    act(() => chat.view.result.current.previous.load());
    await settle();
    expect(failures(chat).map((turn) => turn.taskId)).toEqual(['T2', 'T1']);
    expect(chat.view.result.current.state).toMatchObject({ working: false, pending: [] });
  });

  it("retries a failed task's message that is older than the window by loading it first", async () => {
    const chat = await openedOnFailure([ended('E06', 'task.failed', 'T1'), said('E07', 'later')]);
    const [card] = failures(chat);
    chat.before.mockResolvedValueOnce(olderPage([reply('E02')], 'C0'));
    chat.before.mockResolvedValueOnce(olderPage([said('E00', 'question'), reply('E01')], null));
    await act(async () => chat.view.result.current.retry(card?.id ?? ''));
    await settle();
    expect(chat.before.mock.calls).toEqual([
      ['TH1', 'C1'],
      ['TH1', 'C0'],
    ]);
    const post = (chat.deps.api as unknown as { postMessage: jest.Mock }).postMessage;
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ text: 'question' }));
  });

  it('keeps Retry working after the load of its older message failed', async () => {
    const chat = await openedOnFailure([ended('E06', 'task.failed', 'T1'), said('E07', 'later')]);
    const [card] = failures(chat);
    const api = chat.deps.api as unknown as Api & { postMessage: jest.Mock };
    chat.before.mockRejectedValueOnce(new Error('down'));
    await act(async () => chat.view.result.current.retry(card?.id ?? ''));
    await settle();
    expect(api.postMessage).not.toHaveBeenCalled();
    expect(chat.view.result.current.previous.status).toBe('error');
    chat.before.mockResolvedValueOnce(olderPage([said('E00', 'question')], null));
    await act(async () => chat.view.result.current.retry(card?.id ?? ''));
    await settle();
    expect(api.postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'question' }));
  });
});
