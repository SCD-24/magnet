/*
 * Agent-to-agent messaging E2E, rejection half: cross-tenant, self-send, unknown and deleted
 * recipients against the real send activity, subscriber, RLS and platform-api history route.
 * Needs DATABASE_URL (skipped otherwise). The Policy Guard is a stub.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSendAgentMessage } from '../../../../services/agent-runtime/src/agent-message.js';
import { createAgentMessageSubscriber } from '../../../../services/agent-runtime/src/agent-message-subscriber.js';
import {
  createGuardStub,
  createRegistryAgents,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { GuardStub } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  agentMessages,
  createE2ePools,
  cursorNames,
  cursorOf,
  deleteCursors,
  e2eDatabaseUrl,
  eventsByType,
  seedFixtures,
  sendAs,
  stateFingerprint,
  startPlatformHarness,
  tasksFromEvent,
  tasksOwnedBy,
} from './agent-message-e2e-db-harness.js';
import type {
  E2eFixtures,
  E2ePools,
  PlatformHarness,
  SendActivity,
} from './agent-message-e2e-db-harness.js';
import type { AgentsClient } from '../../../../services/agent-runtime/src/routing.js';
import { scopePoolToTenants } from '../../../../services/agent-runtime/src/tenant-agents-harness.js';

const DATABASE_URL = e2eDatabaseUrl();
const TIMEOUT_MS = 60_000;

describe.skipIf(!DATABASE_URL)('agent messaging E2E: rejections', () => {
  let pools: E2ePools;
  let fx: E2eFixtures;
  let platform: PlatformHarness;
  let guard: GuardStub;
  let send: SendActivity;
  let agents: AgentsClient;
  let ctx: { send: SendActivity; runtime: pg.Pool };
  // Agent ids treated as removed from the registry (see `agentsView`).
  const deleted = new Set<string>();

  /*
   * The registry never deletes agents (registry.agent / agent_definition rows are kept, and
   * handles only move active -> released by the service), so "deleted" is modelled where the
   * code under test observes it: the registry answers NotFound for the id (getAgent) and for
   * its handle (resolveHandle), exactly what a removed agent yields through the real client.
   */
  const agentsView = (base: AgentsClient): AgentsClient => ({
    getAgent: async (r) => {
      if (deleted.has(r.agentId)) throw new ConnectError('agent not found', Code.NotFound);
      return base.getAgent(r);
    },
    resolveHandle: async (r) => {
      const found = await base.resolveHandle(r);
      if (deleted.has(found.id)) throw new ConnectError('handle not found', Code.NotFound);
      return found;
    },
    getDefaultAgent: (r) => base.getDefaultAgent(r),
  });

  beforeAll(async () => {
    const url = DATABASE_URL ?? '';
    pools = createE2ePools(url);
    fx = await seedFixtures(pools.admin);
    guard = createGuardStub();
    agents = agentsView(createRegistryAgents(pools.admin, fx.userIds));
    send = createSendAgentMessage({ pool: pools.runtime, agents, guard, newId: ulid });
    ctx = { send, runtime: pools.runtime };
    platform = await startPlatformHarness(pools.reader, url, fx);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await platform.close();
    await pools.close();
  });

  beforeEach(() => {
    guard.reset();
    deleted.clear();
  });

  const snapshot = async (): Promise<{ msgs: number; events: number; fp: string }> => {
    const [u, v] = [fx.u.id, fx.v.id];
    const msgs = (await agentMessages(pools.runtime, u)).length;
    const vMsgs = (await agentMessages(pools.runtime, v)).length;
    const events =
      (await eventsByType(pools.runtime, u, 'agent.message')).length +
      (await eventsByType(pools.runtime, v, 'agent.message')).length;
    return {
      msgs: msgs + vMsgs,
      events,
      fp: await stateFingerprint(pools.runtime, fx.userIds),
    };
  };

  it(
    'cross-tenant: W targeting Y by id and by handle is rejected, writes nothing and leaks nothing',
    async () => {
      const { x, y } = fx.u.agents;
      const { w } = fx.v.agents;
      // A real thread of U's, so V has something to try to read.
      const seeded = await sendAs(ctx, x, y.handle, 'u-private-thread-text');
      expect(seeded.result.status).toBe('sent');
      const threadId = seeded.result.status === 'sent' ? seeded.result.messageId : '';
      const historyBefore = await platform.getThreadEvents('u', threadId);
      expect(historyBefore.events.length).toBeGreaterThan(0);
      guard.reset();
      const before = await snapshot();

      const secret = 'cross-tenant-secret-text';
      for (const recipient of [y.id, y.handle, `@${y.handle}`]) {
        const { result } = await sendAs(ctx, w, recipient, secret);
        expect(result.status).toBe('rejected');
      }

      expect(await snapshot()).toEqual(before);
      expect(await agentMessages(pools.runtime, fx.v.id)).toEqual([]);
      expect(await eventsByType(pools.runtime, fx.v.id, 'agent.message')).toEqual([]);
      expect(await tasksOwnedBy(pools.runtime, fx.v.id, y.id)).toEqual([]);
      expect(await tasksOwnedBy(pools.runtime, fx.u.id, y.id)).toEqual([]);
      // The permissive guard was never even consulted: the registry layer held on its own.
      expect(guard.callCount).toBe(0);

      expect(await platform.getThreadEvents('u', threadId)).toEqual(historyBefore);
      const asV = await platform.getThreadEvents('v', threadId);
      expect(asV.status).toBe(200);
      expect(asV.events).toEqual([]);
      expect(asV.nextAfter).toBeNull();
      expect(asV.raw).not.toContain('u-private-thread-text');
      expect(asV.raw).not.toContain(secret);
    },
    TIMEOUT_MS,
  );

  it(
    'cross-tenant: a direct insert as runtime_service for V into U agent Y fails the RLS WITH CHECK',
    async () => {
      const { y } = fx.u.agents;
      const { w } = fx.v.agents;
      const before = await snapshot();
      const client = await pools.runtime.connect();
      let code: string | undefined;
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.user_id', $1, true)", [fx.v.id]);
        try {
          await client.query(
            `INSERT INTO runtime.agent_message
               (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
                idempotency_key, hop, sender_task_id, text, event_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, 'forged', $9)`,
            [...[ulid(), fx.v.id, w.id, y.id, ulid(), ulid()], ...[`k-${ulid()}`, ulid(), ulid()]],
          );
        } catch (err) {
          code = (err as { code?: string }).code;
        }
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
      // 42501 insufficient_privilege: "new row violates row-level security policy".
      expect(code).toBe('42501');
      expect(await snapshot()).toEqual(before);
    },
    TIMEOUT_MS,
  );

  it(
    'self-send: X -> X (handle, @handle) is rejected, nothing is written and the guard is not called',
    async () => {
      const { x } = fx.u.agents;
      const before = await snapshot();
      // Fixtures are shared by the file's tests (in any order): X may already have sent messages.
      const sentBefore = await agentMessages(pools.runtime, fx.u.id, x.id);
      for (const recipient of [x.handle, `@${x.handle}`, x.handle.toUpperCase()]) {
        const { result } = await sendAs(ctx, x, recipient, 'talking to myself');
        expect(result).toEqual({ status: 'rejected', error: 'cannot send a message to yourself' });
      }
      expect(guard.callCount).toBe(0);
      expect(await snapshot()).toEqual(before);
      expect(await agentMessages(pools.runtime, fx.u.id, x.id)).toEqual(sentBefore);
    },
    TIMEOUT_MS,
  );

  it(
    'unknown target: an unregistered handle or unknown ULID is rejected, guard never called, nothing written',
    async () => {
      const { x } = fx.u.agents;
      const before = await snapshot();
      for (const recipient of [`nobody${fx.suffix}`, ulid().toLowerCase(), ulid()]) {
        const { result } = await sendAs(ctx, x, recipient, 'anyone there?');
        expect(result).toEqual({ status: 'rejected', error: 'unknown recipient agent' });
      }
      expect(guard.callCount).toBe(0);
      expect(await snapshot()).toEqual(before);
    },
    TIMEOUT_MS,
  );

  it(
    'deleted target (a): sending to an agent already removed from the registry is rejected, nothing written',
    async () => {
      const { x, z } = fx.u.agents;
      deleted.add(z.id);
      const before = await snapshot();
      const { result } = await sendAs(ctx, x, z.handle, 'are you still there?');
      expect(result).toEqual({ status: 'rejected', error: 'unknown recipient agent' });
      expect(guard.callCount).toBe(0);
      expect(await snapshot()).toEqual(before);
      expect(await tasksOwnedBy(pools.runtime, fx.u.id, z.id)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'deleted target (b): recipient deleted after the send is skipped by the subscriber (no_recipient), cursor advances, no retry loop',
    async () => {
      const { x, y } = fx.u.agents;
      const text = 'sent before the recipient vanished';
      const sent = await sendAs(ctx, x, y.handle, text);
      expect(sent.result.status).toBe('sent');
      const messageId = sent.result.status === 'sent' ? sent.result.messageId : '';
      const event = (await eventsByType(pools.runtime, fx.u.id, 'agent.message')).find(
        (e) => e.payload['messageId'] === messageId,
      );
      expect(event).toBeDefined();
      const eventId = event?.id ?? '';

      deleted.add(y.id);
      const cursor = `${cursorNames(fx.suffix).agentMessages}-rejections`;
      const logger = createLogger('e2e', 'silent');
      const warn = vi.spyOn(logger, 'warn');
      const start = vi.fn(() => Promise.resolve({}));
      // Scoped to this file's tenants: DB test files run in parallel on one event log, and a fresh
      // cursor would otherwise drain (and move past) their events too.
      const sub = createAgentMessageSubscriber({
        pool: scopePoolToTenants(pools.runtime, fx.userIds),
        listenClientFactory: () => Promise.reject(new Error('unused')),
        agents,
        temporal: { workflow: { start } },
        logger,
        cursorName: cursor,
      });
      try {
        await sub.drain();
        const skipped = warn.mock.calls.filter(
          (c) =>
            (c[0] as { event?: string; eventId?: string }).event === 'agent_message.no_recipient' &&
            (c[0] as { eventId?: string }).eventId === eventId,
        );
        expect(skipped.length).toBeGreaterThan(0);
        expect(await tasksFromEvent(pools.runtime, fx.u.id, eventId)).toEqual([]);
        expect(await tasksOwnedBy(pools.runtime, fx.u.id, y.id)).toEqual([]);
        const cursorAfter = await cursorOf(pools.admin, cursor);
        expect((cursorAfter ?? '') >= eventId).toBe(true);

        // A further drain re-reads at most the lookback window, skips again and changes nothing.
        const fingerprint = await stateFingerprint(pools.runtime, fx.userIds);
        await sub.drain();
        expect(await stateFingerprint(pools.runtime, fx.userIds)).toBe(fingerprint);
        expect(await tasksFromEvent(pools.runtime, fx.u.id, eventId)).toEqual([]);
        expect((await cursorOf(pools.admin, cursor)) ?? '').toBe(cursorAfter);

        // The sent message stays in U's history.
        const history = await platform.getThreadEvents('u', messageId);
        expect(history.events.some((e) => e.text === text)).toBe(true);
      } finally {
        await deleteCursors(pools.admin, [cursor]);
      }
    },
    TIMEOUT_MS,
  );
});
