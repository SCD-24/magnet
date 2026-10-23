import { describe, expect, it } from 'vitest';
import { createRouterTransport } from '@connectrpc/connect';
import { Computer } from '@magnet/guard-proto';
import { createComputerClient } from './client.js';
import type { ExecuteInput } from './client.js';

const input: ExecuteInput = {
  decisionId: 'dec',
  requestId: '01HZ0000000000000000000000',
  taskId: 'task',
  userId: 'user',
  agentId: 'agent',
  toolRef: 'computer@1:click',
  arguments: { x: 1 },
  destination: 'vm',
  credentialHandle: 'cred',
  executionToken: 'tok',
};

/** A client whose runtime always succeeds, recording each call's deadline. */
function harness(actionTimeoutMs?: number) {
  const timeouts: (number | undefined)[] = [];
  const reply = (ctx: { timeoutMs(): number | undefined }) => {
    timeouts.push(ctx.timeoutMs());
    return { status: 'ok' };
  };
  const transport = createRouterTransport(({ service }) => {
    service(Computer, {
      executeComputerAction: (_req, ctx) => reply(ctx),
      executeFileAction: (_req, ctx) => reply(ctx),
    });
  });
  const client = createComputerClient({
    url: 'unused',
    transport,
    ...(actionTimeoutMs !== undefined && { actionTimeoutMs }),
  });
  return { client, timeouts };
}

/** The transport reports the time left, which is a few ms under the deadline set. */
function expectDeadline(timeouts: (number | undefined)[], ms: number) {
  expect(timeouts).toHaveLength(1);
  expect(timeouts[0]).toBeGreaterThan(ms - 1000);
  expect(timeouts[0]).toBeLessThanOrEqual(ms);
}

describe('computer client wire request', () => {
  it('sends the execution token on both RPCs', async () => {
    const seen: string[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        executeComputerAction: (req) => {
          seen.push(`computer:${req.executionToken}`);
          return { status: 'ok' };
        },
        executeFileAction: (req) => {
          seen.push(`files:${req.executionToken}`);
          return { status: 'ok' };
        },
      });
    });
    const client = createComputerClient({ url: 'unused', transport });
    await client.executeComputerAction(input);
    await client.executeFileAction(input);
    expect(seen).toEqual(['computer:tok', 'files:tok']);
  });
});

describe('computer client deadlines', () => {
  it('sends the default, configured and file deadlines', async () => {
    const a = harness();
    await a.client.executeComputerAction(input);
    expectDeadline(a.timeouts, 420_000);
    const b = harness(500_000);
    await b.client.executeComputerAction(input);
    expectDeadline(b.timeouts, 500_000);
    const c = harness(500_000);
    await c.client.executeFileAction(input);
    expectDeadline(c.timeouts, 60_000);
  });
});
