import { describe, expect, it } from 'vitest';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { Computer } from '@magnet/guard-proto';
import { AGENTS_STAGE_DONE, createAgentsStage, createAgentsStageFor } from './agents-stage.js';
import type { ComputerEraser } from './erase-user-computers.js';

const USER = '01HZ0000000000000000000001';

describe('agents stage call site', () => {
  it('names the stage value the design stores once it is complete', () => {
    expect(AGENTS_STAGE_DONE).toBe('agents_done');
  });

  it('calls EraseUserComputers before purgeAgents, for the user it was given', async () => {
    const events: string[] = [];
    const computers: ComputerEraser = {
      eraseUserComputers: (user) => {
        events.push(`erase:${user}`);
        return Promise.resolve({ destroyed: 2, remaining: 0 });
      },
    };
    const stage = createAgentsStage({
      computers,
      purgeAgents: (user) => {
        events.push(`purge:${user}`);
        return Promise.resolve();
      },
    });
    expect(await stage(USER)).toEqual({ done: true, destroyed: 2 });
    expect(events).toEqual([`erase:${USER}`, `purge:${USER}`]);
  });

  it('does not purge any agent while a VM is left or the runtime refuses', async () => {
    for (const answer of [{ destroyed: 1, remaining: 1 }, new Error('boom')]) {
      let purged = 0;
      const calls: string[] = [];
      const computers: ComputerEraser = {
        eraseUserComputers: (user) => {
          calls.push(user);
          // One call that leaves a VM, then no progress: the run stops.
          return answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve(calls.length === 1 ? answer : { destroyed: 0, remaining: 1 });
        },
      };
      const stage = createAgentsStage({
        computers,
        purgeAgents: () => {
          purged += 1;
          return Promise.resolve();
        },
      });
      expect(await stage(USER)).toMatchObject({ done: false });
      expect(purged).toBe(0);
    }
  });

  it('over the wire: the real client reaches the runtime before the purge', async () => {
    const events: string[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        eraseUserComputers: (req) => {
          events.push(`rpc:${req.userId}`);
          return { destroyed: 1, remaining: 0 };
        },
      });
    });
    const stage = createAgentsStageFor({ url: 'unused', transport }, (user) => {
      events.push(`purge:${user}`);
      return Promise.resolve();
    });
    expect(await stage(USER)).toEqual({ done: true, destroyed: 1 });
    expect(events).toEqual([`rpc:${USER}`, `purge:${USER}`]);
  });

  it('keeps the stage open and purges nothing when the runtime says erasure_not_running', async () => {
    let purged = false;
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        eraseUserComputers: () => {
          throw new ConnectError('erasure_not_running', Code.FailedPrecondition);
        },
      });
    });
    const stage = createAgentsStageFor({ url: 'unused', transport }, () => {
      purged = true;
      return Promise.resolve();
    });
    expect(await stage(USER)).toMatchObject({ done: false });
    expect(purged).toBe(false);
  });
});
