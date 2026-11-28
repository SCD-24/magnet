import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { AliveRelay } from './alive-relay.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const CHILD = '01HZX3Q8V0K6M2N4P5R7S9T1WC';
const PARENT = '01HZX3Q8V0K6M2N4P5R7S9T1WD';
const ROOT = '01HZX3Q8V0K6M2N4P5R7S9T1WE';

/**
 * A pool whose database holds only runtime.task parent links and no runtime.sub_agent rows, as
 * after delegate_task. It answers a query that reads runtime.task.parent_task_id with the
 * ancestors of the task and any other query with no rows.
 */
function delegationPool(parents: Record<string, string>): pg.Pool {
  const query = (text: string, values: string[] = []) => {
    const rows: { task_id: string; ord: number; kind: string }[] = [];
    if (text.includes('runtime.task') && text.includes('parent_task_id')) {
      for (let id = parents[values[0] ?? '']; id !== undefined; id = parents[id]) {
        rows.push({ task_id: id, ord: rows.length + 1, kind: 'delegation' });
      }
    }
    return Promise.resolve({ rows });
  };
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

describe('AliveRelay for a delegate_task child', () => {
  it('repeats the child alive frame for the parent chain without the subAgents flag', async () => {
    const send = vi.fn();
    const relay = new AliveRelay<string>(send);
    const pool = delegationPool({ [CHILD]: PARENT, [PARENT]: ROOT });
    await relay.forward({ pool, logger: { warn: vi.fn() } }, { userId: USER, taskId: CHILD }, [
      'ws',
    ]);
    expect(send.mock.calls).toEqual([
      ['ws', { type: 'alive', taskId: CHILD }],
      ['ws', { type: 'alive', taskId: PARENT }],
      ['ws', { type: 'alive', taskId: ROOT }],
    ]);
  });
});
