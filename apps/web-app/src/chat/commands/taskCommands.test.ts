import { ApiError } from '../../api';
import { STATUS_TOO_SOON_TEXT } from '../StatusSnapshot';
import { FINISHED_TEXT, STATUS_FAILED_TEXT } from '../statusSnapshot';
import { STOP_FAILED_TEXT } from '../stopState';
import { chatContext, lastCard, roomContext, run } from './commandContext-harness';
import { NOTHING_RUNNING_TEXT, taskCommands } from './taskCommands';

const finished = {
  asOf: '2026-01-01T10:00:00Z',
  state: 'finished',
  subject: null,
  current: null,
  stepsDone: 0,
  stepsFailed: 0,
  approval: null,
};

function created(taskId: string, ownerAgentId: string) {
  return { id: `E-${taskId}`, type: 'task.created', payload: { taskId, ownerAgentId } };
}

/** T1 (dev) is older than the latest page, T2 (ops) is in it. */
function room() {
  const ctx = roomContext(['T1', 'T2']);
  ctx.api.getLatestThreadEvents.mockResolvedValue({
    openTasks: [created('T1', 'A1')],
    events: [created('T2', 'A2')],
    prevBefore: null,
  });
  return ctx;
}

describe('/stop', () => {
  it('stops only the running task of a 1:1 chat', async () => {
    const ctx = chatContext(['T1', 'T2']);
    await run(taskCommands, 'stop', ctx);
    expect(ctx.api.cancelTasks).toHaveBeenCalledWith(['T1']);
    expect(lastCard(ctx).title).toBe('Stop requested for 1 task.');
  });

  it('stops every task of a room without a handle', async () => {
    const ctx = room();
    await run(taskCommands, 'stop', ctx);
    expect(ctx.api.cancelTasks).toHaveBeenCalledWith(['T1', 'T2']);
  });

  it.each([
    ['dev', 'T1'],
    ['OPS', 'T2'],
  ])('stops only the tasks of @%s in a room', async (handle, taskId) => {
    const ctx = room();
    await run(taskCommands, 'stop', ctx, { handle });
    expect(ctx.api.cancelTasks).toHaveBeenCalledWith([taskId]);
  });

  it('cancels in batches the API accepts', async () => {
    const ctx = roomContext(Array.from({ length: 51 }, (_, i) => `T${String(i)}`));
    await run(taskCommands, 'stop', ctx);
    expect(ctx.api.cancelTasks.mock.calls.map(([ids]) => (ids as string[]).length)).toEqual([
      50, 1,
    ]);
  });

  it.each([
    ['an unknown handle', { handle: 'nobody' }, 'No agent @nobody in this room'],
    ['other text', { text: 'dev' }, 'Usage: /stop [@handle]'],
  ])('stops nothing for %s', async (_what, args, title) => {
    const ctx = room();
    await run(taskCommands, 'stop', ctx, args);
    expect(ctx.api.cancelTasks).not.toHaveBeenCalled();
    expect(lastCard(ctx)).toMatchObject({ title, tone: 'error' });
  });

  it('says when nothing is running', async () => {
    const ctx = chatContext();
    await run(taskCommands, 'stop', ctx);
    expect(ctx.api.cancelTasks).not.toHaveBeenCalled();
    expect(lastCard(ctx).title).toBe(NOTHING_RUNNING_TEXT);
  });

  it('says when the named agent has nothing running', async () => {
    const ctx = room();
    ctx.api.getLatestThreadEvents.mockResolvedValue({ openTasks: [], events: [] });
    await run(taskCommands, 'stop', ctx, { handle: 'dev' });
    expect(lastCard(ctx).title).toBe('@dev has nothing running.');
  });

  it('reports a failed cancel', async () => {
    const ctx = chatContext(['T1']);
    ctx.api.cancelTasks.mockRejectedValue(new Error('offline'));
    await run(taskCommands, 'stop', ctx);
    expect(lastCard(ctx)).toMatchObject({ title: STOP_FAILED_TEXT, tone: 'error' });
  });
});

describe('/status', () => {
  it('shows a snapshot per task, named by its agent', async () => {
    const ctx = room();
    ctx.api.taskStatus.mockResolvedValue(finished);
    await run(taskCommands, 'status', ctx);
    expect(lastCard(ctx).items).toEqual([
      { label: '@dev', detail: FINISHED_TEXT },
      { label: '@ops', detail: FINISHED_TEXT },
    ]);
  });

  it('reads only the named agent', async () => {
    const ctx = room();
    ctx.api.taskStatus.mockResolvedValue(finished);
    await run(taskCommands, 'status', ctx, { handle: 'ops' });
    expect(ctx.api.taskStatus.mock.calls).toEqual([['T2']]);
  });

  it('says per task why a read failed', async () => {
    const ctx = chatContext(['T1', 'T2']);
    ctx.api.taskStatus
      .mockRejectedValueOnce(new ApiError(429, 'unknown'))
      .mockRejectedValueOnce(new Error('offline'));
    await run(taskCommands, 'status', ctx);
    expect(lastCard(ctx).items?.map((item) => item.detail)).toEqual([
      STATUS_TOO_SOON_TEXT,
      STATUS_FAILED_TEXT,
    ]);
  });

  it('still shows the status when the owners cannot be read', async () => {
    const ctx = room();
    ctx.api.getLatestThreadEvents.mockRejectedValue(new Error('offline'));
    ctx.api.taskStatus.mockResolvedValue(finished);
    await run(taskCommands, 'status', ctx);
    expect(lastCard(ctx).items?.map((item) => item.label)).toEqual(['Agent', 'Agent']);
  });

  it('reports a failed owner read when an agent is named', async () => {
    const ctx = room();
    ctx.api.getLatestThreadEvents.mockRejectedValue(new Error('offline'));
    await run(taskCommands, 'status', ctx, { handle: 'dev' });
    expect(lastCard(ctx)).toMatchObject({ title: STATUS_FAILED_TEXT, tone: 'error' });
  });

  it('says when nothing is running', async () => {
    const ctx = chatContext();
    await run(taskCommands, 'status', ctx);
    expect(lastCard(ctx).title).toBe(NOTHING_RUNNING_TEXT);
  });
});
