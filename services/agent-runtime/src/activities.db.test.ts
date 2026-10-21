import { createPool } from '@magnet/db';
import { describe, expect, it } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import { agents, memory, TASK, tools, USER } from './activities-fixtures.js';

describe.skipIf(!process.env['DATABASE_URL'])('runtime activities (database)', () => {
  it('updates status and appends an event', async () => {
    const pool = createPool(process.env['DATABASE_URL'] ?? '');
    try {
      const acts = createRuntimeActivities({ pool, memory, agents, tools });
      await acts.setTaskStatus({ userId: USER, taskId: TASK, status: 'running' });
      const out = await acts.appendTaskEvent({
        taskId: TASK,
        userId: USER,
        type: 'task.created',
        payload: { taskId: TASK },
      });
      expect(out.eventId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    } finally {
      await pool.end();
    }
  });
});
