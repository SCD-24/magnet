import { readFileSync } from 'node:fs';
import { Code, ConnectError } from '@connectrpc/connect';
import type { SecretsPlacement } from '@magnet/db';
import { describe, expect, it } from 'vitest';
import { parseSecretWhere } from '../../../apps/web-app/src/secretWhere.js';
import {
  AGENT_A,
  AGENT_B,
  HTTP_BAD_GATEWAY,
  HTTP_NOT_FOUND,
  HTTP_OK,
  OTHER,
  USER,
  call,
  db,
  listAgents,
  row,
  seed,
  useSecretsHarness,
} from './secrets-harness.js';
import { whereOfSecret } from './secrets-where.js';

useSecretsHarness();

const CALM = { shared_vm: 'vm-shared', root_now: false, root_before: false, isolated_agents: [] };
const get = async () => (await call('GET', '/v1/secrets/where')).json() as Promise<unknown>;

describe('GET /v1/secrets/where', () => {
  it('reports a ticked secret as withheld on the shared computer while root is on', async () => {
    const mine = seed(USER, { status: 'set', agent_ids: [AGENT_A] });
    db.placement = { ...CALM, root_now: true };
    expect(await get()).toEqual({
      secrets: [
        {
          id: mine.id,
          secretState: 'ok',
          computers: [
            {
              kind: 'shared',
              id: 'vm-shared',
              agentIds: [AGENT_A],
              state: 'withheld_shared_computer',
              rootNow: true,
              rootBefore: false,
            },
          ],
        },
      ],
    });
  });

  it('keeps saying withheld after root is off when it was used there', async () => {
    seed(USER, { status: 'set', agent_ids: [AGENT_A] });
    db.placement = { ...CALM, root_before: true };
    const body = parseSecretWhere(await get());
    const line = Object.values(body)[0]?.computers[0];
    expect(line).toMatchObject({
      state: 'withheld_shared_computer',
      rootNow: false,
      rootBefore: true,
    });
  });

  it('attaches on a calm shared computer', async () => {
    seed(USER, { status: 'set', agent_ids: [AGENT_A] });
    db.placement = CALM;
    expect(Object.values(parseSecretWhere(await get()))[0]?.computers[0]?.state).toBe('attached');
  });

  it('gives an agent with its own computer its own line, and the others the shared one', async () => {
    const mine = seed(USER, { status: 'set', agent_ids: [AGENT_A, AGENT_B] });
    db.placement = { ...CALM, root_now: true, isolated_agents: [AGENT_A] };
    const lines = parseSecretWhere(await get())[mine.id]?.computers;
    expect(lines).toEqual([
      expect.objectContaining({
        kind: 'shared',
        agentIds: [AGENT_B],
        state: 'withheld_shared_computer',
      }),
      expect.objectContaining({ kind: 'own', agentIds: [AGENT_A], state: 'attached' }),
    ]);
  });

  it('says needs_window on an own computer for an ask-each-time secret, root or not', async () => {
    const ask = seed(USER, { status: 'set', agent_ids: [AGENT_A, AGENT_B], ask_each_time: true });
    db.placement = { ...CALM, root_now: true, isolated_agents: [AGENT_A] };
    const lines = parseSecretWhere(await get())[ask.id]?.computers;
    expect(lines).toEqual([
      expect.objectContaining({
        kind: 'shared',
        agentIds: [AGENT_B],
        state: 'withheld_shared_computer',
      }),
      expect.objectContaining({ kind: 'own', agentIds: [AGENT_A], state: 'needs_window' }),
    ]);
  });

  it('keeps an all-agents secret attached on the shared computer under root', async () => {
    const open = seed(USER, { status: 'set', agent_ids: [] });
    db.placement = { ...CALM, root_now: true, root_before: true };
    const lines = parseSecretWhere(await get())[open.id]?.computers;
    expect(lines).toEqual([
      expect.objectContaining({ kind: 'shared', agentIds: [AGENT_A, AGENT_B], state: 'attached' }),
    ]);
  });

  it.each([
    ['ticked, calm computer', [AGENT_A], CALM, 'needs_window'],
    ['ticked, root now', [AGENT_A], { ...CALM, root_now: true }, 'withheld_shared_computer'],
    [
      'ticked, root used before',
      [AGENT_A],
      { ...CALM, root_before: true },
      'withheld_shared_computer',
    ],
    ['all agents, root now', [], { ...CALM, root_now: true }, 'needs_window'],
    ['all agents, root used before', [], { ...CALM, root_before: true }, 'needs_window'],
  ])(
    'ask-each-time secret, %s: the proxy rule puts root first',
    async (_n, agents, placement, want) => {
      const ask = seed(USER, { status: 'set', agent_ids: agents, ask_each_time: true });
      db.placement = placement;
      expect(parseSecretWhere(await get())[ask.id]?.computers[0]?.state).toBe(want);
    },
  );

  it('skips pending and revoked secrets, other users and agents that are not active', async () => {
    seed(USER, { status: 'pending', agent_ids: [AGENT_A] });
    seed(USER, { name: 'old', host: 'old.example.com', status: 'revoked' });
    seed(OTHER, { name: 'theirs', host: 'theirs.example.com', status: 'set' });
    const gone = seed(USER, {
      name: 'gone',
      host: 'gone.example.com',
      status: 'set',
      agent_ids: ['ARCHIVED'],
    });
    db.placement = CALM;
    expect(parseSecretWhere(await get())[gone.id]?.computers).toEqual([]);
    expect(Object.keys(parseSecretWhere(await get()))).toEqual([gone.id]);
  });

  it('carries no name, host, handle or value', async () => {
    seed(USER, {
      name: 'secret-name',
      host: 'secret.example.com',
      status: 'set',
      agent_ids: [AGENT_A],
    });
    db.placement = CALM;
    const text = JSON.stringify(await get());
    expect(text).not.toContain('secret-name');
    expect(text).not.toContain('secret.example.com');
  });

  it('answers 502 and no guess when the placement is unavailable', async () => {
    seed(USER, { status: 'set', agent_ids: [AGENT_A] });
    db.placement = undefined;
    expect((await call('GET', '/v1/secrets/where')).status).toBe(HTTP_BAD_GATEWAY);
  });

  it('answers 502 when the registry fails', async () => {
    db.placement = CALM;
    listAgents.mockRejectedValue(new ConnectError('boom', Code.Internal));
    expect((await call('GET', '/v1/secrets/where')).status).toBe(HTTP_BAD_GATEWAY);
  });

  it('is reachable as GET only', async () => {
    db.placement = CALM;
    expect((await call('GET', '/v1/secrets/where')).status).toBe(HTTP_OK);
    expect((await call('PUT', '/v1/secrets/where', {})).status).toBe(HTTP_NOT_FOUND);
  });

  it('reads every page of agents', async () => {
    const mine = seed(USER, { status: 'set', agent_ids: [] });
    db.placement = CALM;
    listAgents
      .mockResolvedValueOnce({ agents: [{ id: AGENT_A }], nextPageToken: 'p2' })
      .mockResolvedValueOnce({ agents: [{ id: AGENT_B }], nextPageToken: '' });
    expect(parseSecretWhere(await get())[mine.id]?.computers[0]?.agentIds).toEqual([
      AGENT_A,
      AGENT_B,
    ]);
  });
});

/** The cases the Guard and migration 0328 read too: the page must not drift from the proxy. */
interface Vector {
  name: string;
  agent: { isolated: boolean; root: boolean };
  others: { isolated: boolean; root: boolean }[];
  shared_tainted: boolean;
  attachable: boolean;
}
const VECTORS = JSON.parse(
  readFileSync(
    new URL('../../policy-guard/testdata/attached-secrets-vectors.json', import.meta.url),
    'utf8',
  ),
) as { cases: Vector[] };

describe('whereOfSecret against the shared attached-secrets vectors', () => {
  it.each(VECTORS.cases)('$name', (v) => {
    const everyone = [v.agent, ...v.others];
    const ids = everyone.map((_, i) => `A${String(i)}`);
    const placement: SecretsPlacement = {
      sharedVm: 'vm',
      rootNow: everyone.some((a) => !a.isolated && a.root),
      rootBefore: v.shared_tainted,
      isolatedAgents: ids.filter((_, i) => everyone[i]?.isolated),
    };
    const secret = row(USER, { status: 'set', agent_ids: ['A0'] });
    const line = whereOfSecret(secret, placement, new Set(ids)).computers[0];
    expect(line?.state === 'attached').toBe(v.attachable);
  });
});
