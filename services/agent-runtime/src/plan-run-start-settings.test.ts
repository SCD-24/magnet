import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient } from './plan-run-client.js';
import type { PlanRunRow } from './plan-run-store.js';
import { createRunPlanRun } from './plan-run.js';

const store = vi.hoisted(() => ({ loadRun: vi.fn(), failRun: vi.fn() }));
const verify = vi.hoisted(() => ({ runVerify: vi.fn() }));
vi.mock('./plan-run-store.js', () => ({ planRunStore: vi.fn(() => store) }));
vi.mock('./plan-run-verify.js', () => verify);

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const TASK = '01HZZZZZZZZZZZZZZZZZZZZZZT';

const row = (): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'verify', scope: 'wave', wave: 1, repoPath: '~/code/app' },
  ...{ commitSha: null, rerunId: null, state: 'requested', error: null, args: {} },
  ...{ requestedTaskId: TASK, taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ branch: 'feat/x', baseSha: null, baseRef: null, status: 'open' },
  },
});

beforeEach(() => {
  store.loadRun.mockReset().mockResolvedValue(row());
  verify.runVerify.mockReset().mockResolvedValue({ content: 'framed', taint: ['web'] });
});

describe('runPlanRun: what a verify run is given to read settings', () => {
  it('passes its pool and its logger to runVerify', async () => {
    const pool = {} as pg.Pool;
    const logger = { warn: vi.fn() };
    const planRuns = { stop: vi.fn() } as unknown as PlanRunClient;
    const run = createRunPlanRun({ pool, planRuns, maxMinutes: 120, logger });
    await run({ userId: USER, taskId: TASK, parentAgentId: AGENT, runId: RUN });
    const deps = verify.runVerify.mock.calls[0]?.[0];
    expect(deps.pool).toBe(pool);
    expect(deps.logger).toBe(logger);
  });
});
