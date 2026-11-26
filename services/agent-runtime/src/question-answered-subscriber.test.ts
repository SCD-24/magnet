import { createLogger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { handleQuestionAnswered } from './question-answered-subscriber.js';
import type { RoutingDeps } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const QUESTION = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const SELECT_SQL = 'SELECT workflow_id FROM runtime.task';

const payload = (over: object = {}) => ({
  id: QUESTION,
  threadId: THREAD,
  agentId: AGENT,
  taskId: TASK,
  optionIds: ['yes'],
  ...over,
});
const row = (p: object) => ({ id: 'E', user_id: USER, payload: p });

/** `tasks` = the rows the lookup returns (it filters in SQL); `signal` = the workflow handle's. */
function setup(tasks: { workflow_id: string }[], signal?: () => Promise<void>) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return Promise.resolve({ rows: sql.includes(SELECT_SQL) ? tasks : [] });
    },
    release: () => undefined,
  };
  const send = vi.fn<(name: string, arg: unknown) => Promise<void>>(
    signal ?? (() => Promise.resolve()),
  );
  const getHandle = vi.fn<(id: string) => { signal: typeof send }>(() => ({ signal: send }));
  const deps = {
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    logger: createLogger('test', 'silent'),
    temporal: { workflow: { start: vi.fn(), getHandle } },
    newId: () => 'ID',
  } as unknown as RoutingDeps;
  return { deps, queries, send, getHandle };
}

describe('question.answered subscriber', () => {
  it('signals the waiting task workflow with the question and the chosen option ids', async () => {
    const t = setup([{ workflow_id: 'wf-1' }]);
    expect(await handleQuestionAnswered(t.deps, row(payload({ optionIds: ['a', 'b'] })))).toBe(
      true,
    );
    expect(t.getHandle).toHaveBeenCalledWith('wf-1');
    expect(t.send.mock.calls).toEqual([
      ['questionAnswered', { questionId: QUESTION, optionIds: ['a', 'b'] }],
    ]);
  });

  it("looks the task up as the event's user, owned by the asking agent, only if unfinished", async () => {
    const t = setup([]);
    await handleQuestionAnswered(t.deps, row(payload()));
    const select = t.queries.find((q) => q.sql.includes(SELECT_SQL));
    expect(select?.params).toEqual([TASK, USER, AGENT]);
    expect(select?.sql).toContain("'awaiting_approval'");
    expect(select?.sql).not.toContain("'done'");
    expect(t.queries.some((q) => q.sql.includes('set_config'))).toBe(true);
  });

  it('signals nothing for a finished or foreign task, or a question with no task', async () => {
    const none = setup([]);
    expect(await handleQuestionAnswered(none.deps, row(payload()))).toBe(true);
    expect(none.getHandle).not.toHaveBeenCalled();
    const noTask = setup([{ workflow_id: 'wf-1' }]);
    const asked: Record<string, unknown> = payload();
    delete asked['taskId'];
    expect(await handleQuestionAnswered(noTask.deps, row(asked))).toBe(true);
    expect(noTask.queries).toHaveLength(0);
    expect(noTask.getHandle).not.toHaveBeenCalled();
  });

  it('skips an invalid payload without touching the database', async () => {
    for (const bad of [{}, payload({ optionIds: [] }), payload({ id: 'nope' })]) {
      const t = setup([{ workflow_id: 'wf-1' }]);
      expect(await handleQuestionAnswered(t.deps, row(bad))).toBe(true);
      expect(t.queries).toHaveLength(0);
      expect(t.send).not.toHaveBeenCalled();
    }
  });

  it('treats a workflow that already ended as done', async () => {
    const gone = () => Promise.reject(new WorkflowNotFoundError('gone', 'wf-1', undefined));
    const t = setup([{ workflow_id: 'wf-1' }], gone);
    expect(await handleQuestionAnswered(t.deps, row(payload()))).toBe(true);
  });

  it('prefixes every log event with question_answered', async () => {
    const gone = () => Promise.reject(new WorkflowNotFoundError('gone', 'wf-1', undefined));
    const events: string[] = [];
    const record = (obj: unknown) => events.push((obj as { event: string }).event);
    for (const [tasks, signal] of [
      [[{ workflow_id: 'wf-1' }], undefined],
      [[{ workflow_id: 'wf-1' }], gone],
    ] as const) {
      const t = setup([...tasks], signal);
      vi.spyOn(t.deps.logger, 'info').mockImplementation(record);
      vi.spyOn(t.deps.logger, 'warn').mockImplementation(record);
      await handleQuestionAnswered(t.deps, row(payload()));
    }
    expect(events).toEqual(['question_answered.signalled', 'question_answered.workflow_gone']);
  });

  it('throws any other signal failure so the batch is retried', async () => {
    const t = setup([{ workflow_id: 'wf-1' }], () => Promise.reject(new Error('unavailable')));
    await expect(handleQuestionAnswered(t.deps, row(payload()))).rejects.toThrow('unavailable');
  });
});
