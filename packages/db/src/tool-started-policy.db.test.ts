import { describe, expect, it } from 'vitest';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

const TOOL_STARTED = 'tool.started';
const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;

describe.skipIf(!dbUrl)('tool.started event policy (0144, integration)', () => {
  it('lets agent_worker_writer insert tool.started as untrusted', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      const res = await c.query(INSERT_SQL, [
        randomUlid(),
        A,
        TOOL_STARTED,
        'agent-worker',
        'untrusted',
      ]);
      expect(res.rowCount).toBe(1);
    });
  });

  it('refuses tool.started from agent_worker_writer with another trust value', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      const wrongTrust = [randomUlid(), A, TOOL_STARTED, 'agent-worker', 'system'];
      await expectDenied(c, INSERT_SQL, wrongTrust, PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
