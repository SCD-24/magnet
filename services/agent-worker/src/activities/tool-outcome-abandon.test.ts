import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { CancelledFailure } from '@temporalio/activity';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), insert: vi.fn(), list: vi.fn() }));
vi.mock('@magnet/db', () => ({
  insertSecretRequest: mocks.insert,
  listActiveHostSecrets: () => Promise.resolve([]),
  listUserSecrets: mocks.list,
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import type { GuardClient } from '../guard/client.js';
import { StepAbandoned } from './cancellation.js';
import type { CancelSource } from './cancellation.js';
import { runToolUses } from './tools.js';
import type { ToolContext } from './tools.js';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
const secretsTool = {
  ...{ modelName: 'secrets_request', toolRef: 'secrets@1:request', toolId: 'secrets' },
  ...{ version: 1, action: 'request', description: 'asks', inputSchema: { type: 'object' } },
  ...{ destination: 'internal:secrets', credentialHandle: '' },
};
const input = { name: 'github', host: 'api.github.com', scheme: 'bearer', reason: 'read repos' };
const use = (id: string) => ({ type: 'tool_use', id, name: 'secrets_request', input }) as const;

/** A cancel source the test trips by hand: as an abandoned attempt, or as a user Stop. */
function switchOf(kind: 'abandoned' | 'requested') {
  const abort = new AbortController();
  const source: CancelSource = {
    signal: abort.signal,
    requested: () => kind === 'requested' && abort.signal.aborted,
    abandoned: () => kind === 'abandoned' && abort.signal.aborted,
  };
  return { source, trip: () => abort.abort() };
}

/** Event types and statuses of the event_log rows inserted so far, in order. */
function insertedEvents(): unknown[][] {
  return mocks.query.mock.calls
    .filter(([sql]) => typeof sql === 'string' && sql.includes('event_log.event'))
    .map(([, params]) => {
      const p = params as unknown[];
      const payload = JSON.parse(p[4] as string) as { status?: string };
      return [p[3], payload.status];
    });
}

/** A round of three calls whose first call trips `kind` while it runs. */
async function runRound(kind: 'abandoned' | 'requested') {
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.list.mockResolvedValue([]);
  mocks.insert.mockResolvedValue({ ...input, id: 'row-1', status: 'pending' });
  const s = switchOf(kind);
  const proposeAction = vi.fn(() => {
    s.trip();
    return Promise.resolve(create(ActionOutcomeSchema, { outcome: Outcome.ALLOW }));
  });
  const ctx = {
    ...{ pool: {} as pg.Pool, userId: ULID_B, agentId: ULID_A, taskId: ULID_B },
    ...{ newRequestId: () => ULID_A, definitionVersion: 'v1', tools: [secretsTool] },
    guardFor: () => ({ proposeAction }) as unknown as GuardClient,
    gateEnforced: () => Promise.resolve(false),
    cancel: s.source,
  } as unknown as ToolContext;
  const run = runToolUses(ctx, [use('u1'), use('u2'), use('u3')]);
  return { run, proposeAction };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('runToolUses on an attempt Temporal abandoned', () => {
  it('stops before the second call: no tool.started for it, it never runs', async () => {
    const { run, proposeAction } = await runRound('abandoned');
    await expect(run).rejects.toBeInstanceOf(StepAbandoned);
    expect(proposeAction).toHaveBeenCalledTimes(1);
    expect(insertedEvents()).toEqual([
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolOutcome, 'ok'],
    ]);
  });

  it('a user Stop still ends the next call as cancelled', async () => {
    const { run, proposeAction } = await runRound('requested');
    await expect(run).rejects.toBeInstanceOf(CancelledFailure);
    expect(proposeAction).toHaveBeenCalledTimes(1);
    expect(insertedEvents()).toEqual([
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolOutcome, 'ok'],
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolOutcome, 'cancelled'],
    ]);
  });
});
