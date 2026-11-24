import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import { stopNote } from './cancelled-context.js';
import {
  AGENT,
  THREAD,
  TASK,
  USER,
  baseDeps,
  countingPool,
  roomRows,
} from './build-context-fixtures.js';

describe('buildContext cancelled tasks', () => {
  const EARLIER_SQL = 'AS by_user';
  const TOOLS_SQL = "type = 'tool.outcome'";
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  const turn = (role: string, text: string, minute: number) => ({
    role,
    text,
    createdAt: at(minute).toISOString(),
  });
  const task = (id: string, status: string, text: string, minute: number, byUser = false) => ({
    ...{ id, status, text, occurred_at: at(minute), by_user: byUser },
  });

  const run = async (earlier: unknown[], inRoom = false) => {
    const toolParams: unknown[] = [];
    const { pool } = countingPool((sql, params) => {
      if (sql.includes(EARLIER_SQL)) return earlier;
      if (!sql.includes(TOOLS_SQL)) return inRoom ? roomRows(sql) : [];
      toolParams.push(params);
      return [{ tool_ref: 'files@1:write' }, { tool_ref: 'files@1:write' }, { tool_ref: 'x@1:y' }];
    });
    const deps = baseDeps(pool);
    const history = [turn('user', 'first', 1), turn('agent', 'reply', 2)];
    deps.memory.buildContext = vi.fn().mockResolvedValue({ turns: history, memoryItems: [] });
    const req = { userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK };
    const out = await createRuntimeActivities(deps).buildContext(req);
    return { turns: out.context.turns, roomMembers: out.context.roomMembers, toolParams };
  };

  it('tells the agent not to redo the stopped work when no action had completed', () => {
    expect(stopNote([])).toBe(
      'The user stopped your previous work here; no actions had completed.' +
        ' Do not continue or redo the stopped work unless the user asks for it again.',
    );
  });

  it('keeps the messages of cancelled tasks and notes that the user stopped the work', async () => {
    const out = await run([
      task('C3', 'cancelled', 'queued two', 5),
      task('C2', 'cancelled', 'running one', 4, true),
      task('D1', 'done', 'first', 1),
      task('C0', 'cancelled', 'too old', 0),
    ]);
    expect(out.turns).toEqual([
      turn('user', 'first', 1),
      turn('agent', 'reply', 2),
      turn('user', 'running one', 4),
      turn('user', 'queued two', 5),
      turn(
        'system',
        'The user stopped your previous work here; 3 actions had completed: files@1:write, x@1:y.' +
          ' Do not continue or redo the stopped work unless the user asks for it again.',
        5,
      ),
    ]);
    expect(out.toolParams).toEqual([[['C3', 'C2']]]);
  });

  it('adds no note when the task before this one was not stopped by the user', async () => {
    const out = await run([task('D3', 'done', 'later', 6), task('C2', 'cancelled', 'gone', 4)]);
    expect(out.turns.map((t) => t.text)).toEqual(['first', 'reply', 'gone']);
    expect(out.toolParams).toEqual([]);
  });

  it('in a room, merges the cancelled and failed messages and the stop note, and keeps the members', async () => {
    const out = await run(
      [
        task('C2', 'cancelled', 'running one', 4, true),
        task('F1', 'failed', 'broke', 3),
        task('D1', 'done', 'first', 1),
      ],
      true,
    );
    expect(out.turns).toHaveLength(5);
    expect(out.turns.slice(2)).toEqual([
      turn('user', 'broke', 3),
      turn('user', 'running one', 4),
      turn(
        'system',
        'The user stopped your previous work here; 3 actions had completed: files@1:write, x@1:y.' +
          ' Do not continue or redo the stopped work unless the user asks for it again.',
        4,
      ),
    ]);
    expect(out.roomMembers).toHaveLength(2);
    expect(out.toolParams).toEqual([[['C2']]]);
  });
});
