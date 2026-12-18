import { describe, expect, it } from 'vitest';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { create, ScalarType } from '@bufbuild/protobuf';
import { Computer, EraseUserComputersResponseSchema } from '@magnet/guard-proto';
import {
  createComputerEraser,
  ERASE_COMPUTERS_MAX_CALLS,
  eraseUserComputersStage,
  runAgentsStage,
} from './erase-user-computers.js';
import type { ComputerEraser, EraseComputersAnswer } from './erase-user-computers.js';

const USER = '01HZ0000000000000000000001';

/** A runtime that answers each call from the script (an answer or an error), recording the users. */
function scripted(script: (EraseComputersAnswer | Error)[]) {
  const users: string[] = [];
  const eraser: ComputerEraser = {
    eraseUserComputers: (userId) => {
      users.push(userId);
      const next = script.shift();
      if (next === undefined) return Promise.reject(new Error('script exhausted'));
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  };
  return { eraser, users };
}

describe('EraseUserComputers stage', () => {
  it('is done on the first call that answers remaining 0', async () => {
    const { eraser, users } = scripted([{ destroyed: 2, remaining: 0 }]);
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({ done: true, destroyed: 2 });
    expect(users).toEqual([USER]);
  });

  it('is done at once for a user with no VM (idempotent re-run)', async () => {
    const { eraser } = scripted([{ destroyed: 0, remaining: 0 }]);
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({ done: true, destroyed: 0 });
  });

  it('calls again while VMs remain and a call made progress, and sums what was destroyed', async () => {
    const { eraser, users } = scripted([
      { destroyed: 1, remaining: 2 },
      { destroyed: 2, remaining: 0 },
    ]);
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({ done: true, destroyed: 3 });
    expect(users).toEqual([USER, USER]);
  });

  it('is not done when VMs remain and the call destroyed none', async () => {
    const { eraser, users } = scripted([{ destroyed: 0, remaining: 1 }]);
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({
      done: false,
      reason: 'no_progress',
      destroyed: 0,
      remaining: 1,
    });
    expect(users).toHaveLength(1);
  });

  it('stops at the per-run call cap with VMs left', async () => {
    const answers = Array.from({ length: ERASE_COMPUTERS_MAX_CALLS + 5 }, () => ({
      destroyed: 1,
      remaining: 5,
    }));
    const { eraser, users } = scripted(answers);
    const result = await eraseUserComputersStage(eraser, USER);
    expect(result).toMatchObject({ done: false, reason: 'too_many_calls' });
    expect(users).toHaveLength(ERASE_COMPUTERS_MAX_CALLS);
  });

  it('is not done on the cold tier being down, and does not call again', async () => {
    const { eraser, users } = scripted([
      new ConnectError('cold_tier_unavailable', Code.Unavailable),
    ]);
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({
      done: false,
      reason: 'cold_tier_unavailable',
      destroyed: 0,
    });
    expect(users).toHaveLength(1);
  });

  it('keeps what an earlier call destroyed when a later call fails', async () => {
    const { eraser } = scripted([
      { destroyed: 1, remaining: 1 },
      new ConnectError('cold_tier_unavailable', Code.Unavailable),
    ]);
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({
      done: false,
      reason: 'cold_tier_unavailable',
      destroyed: 1,
    });
  });

  it('is not done when the runtime sees no running erasure request', async () => {
    const { eraser } = scripted([new ConnectError('erasure_not_running', Code.FailedPrecondition)]);
    expect(await eraseUserComputersStage(eraser, USER)).toMatchObject({
      done: false,
      reason: 'erasure_not_running',
    });
  });

  it.each([
    [new ConnectError('boom', Code.Internal), 'error:internal'],
    [new ConnectError('caller_not_allowed', Code.PermissionDenied), 'error:permissiondenied'],
    [new ConnectError('slow', Code.DeadlineExceeded), 'error:deadlineexceeded'],
    [new ConnectError('other', Code.Unavailable), 'error:unavailable'],
    [new Error('socket reset'), 'error:unknown'],
  ])(
    'is not done on any other error (%#), and the reason carries no message',
    async (err, reason) => {
      const { eraser } = scripted([err]);
      const result = await eraseUserComputersStage(eraser, USER);
      expect(result).toEqual({ done: false, reason, destroyed: 0 });
      expect(JSON.stringify(result)).not.toContain(USER);
    },
  );

  it.each([-1, 1.5, Number.NaN])('does not trust a malformed answer (%s)', async (n) => {
    const { eraser } = scripted([{ destroyed: 0, remaining: n }]);
    expect(await eraseUserComputersStage(eraser, USER)).toMatchObject({ done: false });
  });

  it.each(['', 'user', '../x', USER.toLowerCase(), `${USER}0`])(
    'sends nothing for a user id that is not a ULID (%j)',
    async (bad) => {
      const { eraser, users } = scripted([{ destroyed: 0, remaining: 0 }]);
      expect(await eraseUserComputersStage(eraser, bad)).toEqual({
        done: false,
        reason: 'invalid_user',
        destroyed: 0,
      });
      expect(users).toEqual([]);
    },
  );
});

describe('agents stage order: VMs before registry.purge_agent', () => {
  /** Records the order of calls across the runtime and the purge. */
  function ordered(script: (EraseComputersAnswer | Error)[], purgeFails = false) {
    const events: string[] = [];
    const inner = scripted(script);
    const computers: ComputerEraser = {
      eraseUserComputers: async (u) => {
        events.push('erase');
        return inner.eraser.eraseUserComputers(u);
      },
    };
    const purgeAgents = async () => {
      events.push('purge');
      if (purgeFails) throw new Error('db down');
    };
    return { deps: { computers, purgeAgents }, events };
  }

  it('purges the agents only after a call answered remaining 0', async () => {
    const { deps, events } = ordered([
      { destroyed: 1, remaining: 1 },
      { destroyed: 1, remaining: 0 },
    ]);
    expect(await runAgentsStage(deps, USER)).toEqual({ done: true, destroyed: 2 });
    expect(events).toEqual(['erase', 'erase', 'purge']);
  });

  it('never purges when the call fails', async () => {
    const { deps, events } = ordered([new ConnectError('x', Code.Internal)]);
    expect(await runAgentsStage(deps, USER)).toMatchObject({
      done: false,
      reason: 'error:internal',
    });
    expect(events).toEqual(['erase']);
  });

  it('never purges when VMs remain', async () => {
    const { deps, events } = ordered([{ destroyed: 0, remaining: 3 }]);
    expect(await runAgentsStage(deps, USER)).toMatchObject({ done: false, reason: 'no_progress' });
    expect(events).not.toContain('purge');
  });

  it('never purges on the cold tier being down', async () => {
    const { deps, events } = ordered([new ConnectError('cold_tier_unavailable', Code.Unavailable)]);
    expect(await runAgentsStage(deps, USER)).toMatchObject({ reason: 'cold_tier_unavailable' });
    expect(events).toEqual(['erase']);
  });

  it('is not done when the purge fails, and a replay finds no VM left', async () => {
    const { deps } = ordered([{ destroyed: 1, remaining: 0 }], true);
    expect(await runAgentsStage(deps, USER)).toEqual({
      done: false,
      reason: 'purge_failed',
      destroyed: 1,
    });
    const replay = ordered([{ destroyed: 0, remaining: 0 }]);
    expect(await runAgentsStage(replay.deps, USER)).toEqual({ done: true, destroyed: 0 });
  });

  it('does not purge for an invalid user id', async () => {
    const { deps, events } = ordered([]);
    expect(await runAgentsStage(deps, 'nope')).toMatchObject({ reason: 'invalid_user' });
    expect(events).toEqual([]);
  });
});

describe('createComputerEraser wire call', () => {
  it('sends EraseUserComputers with only the user id, a deadline, and maps the answer', async () => {
    const seen: { user: string; timeoutMs: number | undefined }[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        eraseUserComputers: (req, ctx) => {
          seen.push({ user: req.userId, timeoutMs: ctx.timeoutMs() });
          return { destroyed: 2, remaining: 1 };
        },
      });
    });
    const eraser = createComputerEraser({ url: 'unused', transport });
    expect(await eraser.eraseUserComputers(USER)).toEqual({ destroyed: 2, remaining: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.user).toBe(USER);
    expect(seen[0]?.timeoutMs).toBeGreaterThan(0);
  });

  it('propagates the runtime refusal so the stage reads it as not done', async () => {
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        eraseUserComputers: () => {
          throw new ConnectError('cold_tier_unavailable', Code.Unavailable);
        },
      });
    });
    const eraser = createComputerEraser({ url: 'unused', transport });
    expect(await eraseUserComputersStage(eraser, USER)).toMatchObject({
      done: false,
      reason: 'cold_tier_unavailable',
    });
  });

  it('requires https and mTLS material without an injected transport', () => {
    expect(() => createComputerEraser({ url: 'https://x' })).toThrow('TLS material');
  });
});

describe('EraseUserComputersResponse generated types (infosec F3)', () => {
  it('declares destroyed and remaining as int32, so protobuf-es yields number, not bigint', () => {
    const fields = EraseUserComputersResponseSchema.fields;
    const scalars = Object.fromEntries(
      fields.map((f) => [f.name, f.fieldKind === 'scalar' ? f.scalar : undefined]),
    );
    // A move to int64/uint64 would give bigint: Number.isInteger(bigint) is false, every answer
    // would read as malformed and the stage would never finish. This fails first; convert with
    // Number() after a bounds check if it ever does.
    expect(scalars).toEqual({ destroyed: ScalarType.INT32, remaining: ScalarType.INT32 });
  });

  it('a real generated answer is read as done / not done, never as malformed', async () => {
    const answers = [
      create(EraseUserComputersResponseSchema, { destroyed: 1, remaining: 1 }),
      create(EraseUserComputersResponseSchema, { destroyed: 1, remaining: 0 }),
    ];
    expect(typeof answers[0]?.destroyed).toBe('number');
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        eraseUserComputers: () => answers.shift() ?? { destroyed: 0, remaining: 9 },
      });
    });
    const eraser = createComputerEraser({ url: 'unused', transport });
    expect(await eraseUserComputersStage(eraser, USER)).toEqual({ done: true, destroyed: 2 });
  });
});
