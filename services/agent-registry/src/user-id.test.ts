import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createAdminHandlers } from './admin.js';
import {
  approveAgentRequestTx,
  listAgentRequestsTx,
  rejectAgentRequestTx,
} from './agent-requests.js';
import { setAgentToolsTx } from './agent-tools.js';
import {
  archiveAgentTx,
  getAgentTx,
  listAgentsTx,
  registerAgents,
  renameHandleTx,
} from './agents.js';
import { createChannelLinksHandlers } from './channel-links.js';
import { ulidSchema, userIdSchema } from './common.js';
import {
  deployDefinitionTx,
  getDefinitionTx,
  rollbackDeploymentTx,
  setAgentEffortTx,
  setAgentModelTx,
  updateAgentProfileTx,
} from './definitions.js';
import { createPrincipalsHandlers } from './principals.js';
import { purgeAgentTx } from './purge.js';
import { unarchiveAgentTx } from './unarchive.js';

const SYSTEM = '0'.repeat(26);
const USER = '01HZX'.padEnd(24, '0') + 'AA';
const OTHER = '01HZX'.padEnd(24, '0') + 'BB';

const ctx = { values: createContextValues() } as unknown as HandlerContext;
const sentinel = new Error('connect called');

// The handlers are called without a peer identity: opt in to the dev-only mode.
beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function stubPool(): { pool: pg.Pool; connect: ReturnType<typeof vi.fn> } {
  const connect = vi.fn().mockRejectedValue(sentinel);
  return { pool: { connect } as unknown as pg.Pool, connect };
}

/** Superset of every field the touched request schemas read (extra keys are stripped). */
function payload(userId: string): Record<string, unknown> {
  return {
    userId,
    agentId: OTHER,
    requestId: OTHER,
    requestedByAgentId: OTHER,
    eventId: OTHER,
    identityId: OTHER,
    version: 1,
    expectedVersion: 1,
    acknowledge: false,
    acknowledgeUnevaluated: false,
    tools: [],
    specJson: new Uint8Array(),
    proposedSpecJson: new Uint8Array(),
    reason: 'r',
    handle: '@h',
    newHandle: '@h',
    status: '',
    pageSize: 0,
    pageToken: '',
    includeArchived: false,
    provider: '',
    model: '',
    name: 'n',
    code: 'c',
    kind: 'slack',
    externalUserId: 'x',
  };
}

async function failure(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

const isUserIdRejection = (e: unknown): boolean =>
  e instanceof ConnectError &&
  e.code === Code.InvalidArgument &&
  /must be a user ULID/.test(e.message);

type Tx = (client: pg.PoolClient, req: unknown) => Promise<unknown>;
const TX: [string, Tx][] = [
  ['listAgentRequestsTx', listAgentRequestsTx],
  ['approveAgentRequestTx', approveAgentRequestTx],
  ['rejectAgentRequestTx', rejectAgentRequestTx],
  ['setAgentToolsTx', setAgentToolsTx],
  ['getAgentTx', getAgentTx],
  ['listAgentsTx', listAgentsTx],
  ['archiveAgentTx', archiveAgentTx],
  ['renameHandleTx', renameHandleTx],
  ['deployDefinitionTx', deployDefinitionTx],
  ['getDefinitionTx', getDefinitionTx],
  ['rollbackDeploymentTx', rollbackDeploymentTx],
  ['setAgentModelTx', setAgentModelTx],
  ['setAgentEffortTx', setAgentEffortTx],
  ['updateAgentProfileTx', updateAgentProfileTx],
  ['purgeAgentTx', purgeAgentTx],
  ['unarchiveAgentTx', unarchiveAgentTx],
];

describe('userIdSchema', () => {
  it('rejects the system user but still accepts ordinary ULIDs', () => {
    expect(userIdSchema.safeParse(SYSTEM).success).toBe(false);
    expect(userIdSchema.safeParse('bad').success).toBe(false);
    expect(userIdSchema.safeParse(USER).success).toBe(true);
    expect(ulidSchema.safeParse(SYSTEM).success).toBe(true);
  });
});

describe('parseInput error text', () => {
  it('joins each issue as path plus custom message, object refinements last', async () => {
    const query = vi.fn();
    const req = { ...payload('bad'), agentId: 'x', provider: 'anthropic' };
    const err = await failure(() => setAgentModelTx({ query } as unknown as pg.PoolClient, req));
    expect(err instanceof ConnectError && err.rawMessage).toBe(
      'userId must be a ULID; agentId must be a ULID; model_incomplete',
    );
  });
});

describe.each(TX)('%s', (_name, tx) => {
  it('rejects the system user id as InvalidArgument without touching the client', async () => {
    const query = vi.fn();
    const err = await failure(() => tx({ query } as unknown as pg.PoolClient, payload(SYSTEM)));
    expect(isUserIdRejection(err)).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });
  it('accepts a normal user ULID past validation', async () => {
    const query = vi.fn().mockRejectedValue(sentinel);
    const err = await failure(() => tx({ query } as unknown as pg.PoolClient, payload(USER)));
    expect(isUserIdRejection(err)).toBe(false);
  });
});

describe('Q4: system user id at the handler boundary', () => {
  type Call = (pool: pg.Pool, userId: string) => unknown;
  type Handlers = Record<string, (r: unknown, c: unknown) => unknown>;
  const admin =
    (name: string): Call =>
    (pool, userId) =>
      (createAdminHandlers(pool) as unknown as Handlers)[name]?.(payload(userId), ctx);
  const channel =
    (name: string): Call =>
    (pool, userId) =>
      (createChannelLinksHandlers(pool) as unknown as Handlers)[name]?.(payload(userId), ctx);
  const principals =
    (name: 'getAgentPrincipal' | 'listGrants'): Call =>
    (pool, userId) =>
      createPrincipalsHandlers(pool)[name]({ userId, agentId: OTHER });
  const runtime =
    (name: string): Call =>
    (pool, userId) => {
      let impl: Record<string, (r: unknown) => unknown> = {};
      const router = { service: (_s: unknown, i: unknown) => (impl = i as typeof impl) };
      registerAgents(router as never, pool);
      return impl[name]?.(payload(userId));
    };
  const CASES: [string, Call][] = [
    ['admin.getAgent', admin('getAgent')],
    ['admin.listAgents', admin('listAgents')],
    ['admin.purgeAgent', admin('purgeAgent')],
    ['admin.createAgentRequest', admin('createAgentRequest')],
    ['channel.listChannelIdentities', channel('listChannelIdentities')],
    ['channel.checkDestination', channel('checkDestination')],
    ['channel.confirmLinkCode', channel('confirmLinkCode')],
    ['channel.getNotificationRoute', channel('getNotificationRoute')],
    ['principals.getAgentPrincipal', principals('getAgentPrincipal')],
    ['principals.listGrants', principals('listGrants')],
    ['agents.listAgents', runtime('listAgents')],
    ['agents.getAgent', runtime('getAgent')],
    ['agents.resolveHandle', runtime('resolveHandle')],
    ['agents.getDefaultAgent', runtime('getDefaultAgent')],
  ];

  it.each(CASES)('%s rejects the system id and never connects', async (_n, call) => {
    const { pool, connect } = stubPool();
    const err = await failure(() => call(pool, SYSTEM));
    expect(isUserIdRejection(err)).toBe(true);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(CASES)('%s lets a normal ULID through validation', async (_n, call) => {
    const { pool } = stubPool();
    const err = await failure(() => call(pool, USER));
    expect(isUserIdRejection(err)).toBe(false);
  });
});
