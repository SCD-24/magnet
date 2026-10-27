/*
 * Per-test scenario plumbing of the agent-message delivery E2E (agent-message.e2e.db.test.ts):
 * fresh tenants, subscribers with their own primed cursors, a starter scoped to those tenants,
 * and the platform / workflow assertions the tests share. Never imported by production code
 * (excluded from the build).
 */
import { workflowIdFor } from '@magnet/runtime-contracts';
import type { SendAgentMessageResult } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { expect } from 'vitest';
import { createAgentMessageSubscriber } from '../../../../services/agent-runtime/src/agent-message-subscriber.js';
import {
  createRegistryAgents,
  drainUntilStable,
  waitFor,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { E2eTemporal } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import {
  cursorNames,
  eventsByType,
  seedFixtures,
  seedUserMessage,
  startPlatformHarness,
  stateFingerprint,
} from './agent-message-e2e-db-harness.js';
import type {
  E2eFixtures,
  E2ePools,
  EventLogRow,
  PlatformHarness,
  StreamCapture,
} from './agent-message-e2e-db-harness.js';
import type { WorkflowStarter } from '../../../../services/agent-runtime/src/routing.js';
import { createSubscriber } from '../../../../services/agent-runtime/src/subscriber.js';
import { scopePoolToTenants } from '../../../../services/agent-runtime/src/tenant-agents-harness.js';
import type {
  Subscriber,
  SubscriberDeps,
} from '../../../../services/agent-runtime/src/subscriber.js';

/** Live handles of the suite, read lazily because they are created in `beforeAll`. */
export interface ScenarioEnv {
  pools(): E2ePools;
  temporal(): E2eTemporal;
  databaseUrl: string;
}

/** One test's isolated tenants and subscribers. */
export interface Scenario {
  fx: E2eFixtures;
  names: ReturnType<typeof cursorNames>;
  router: Subscriber;
  delivery: Subscriber;
  /** A new agent.message subscriber on the scenario's cursor (a "restarted" process). */
  makeDelivery(starter?: WorkflowStarter): Subscriber;
  /** Drain both subscribers until nothing changes any more. */
  settle(): Promise<number>;
}

/** The messageId of a `sent` result; throws for any other outcome. */
export const sentId = (r: SendAgentMessageResult): string => {
  if (r.status !== 'sent') throw new Error(`expected sent, got ${r.status}`);
  return r.messageId;
};

/** Wait until the real clock moved on, so ULIDs of consecutive rows sort in creation order. */
export const tick = async (): Promise<void> => {
  const t0 = Date.now();
  await waitFor(() => Date.now() > t0, { intervalMs: 1 });
};

/** Helpers bound to the suite's pools and Temporal environment. */
export interface ScenarioKit {
  scenario(): Promise<Scenario>;
  /** Workflow starter limited to the scenario's users; `failNth` makes that start throw. */
  scoped(fx: E2eFixtures, failNth?: number): WorkflowStarter;
  /** Upsert a subscriber cursor (also rewinds it). */
  setCursor(name: string, lastEventId: string): Promise<unknown>;
  /** Cursor names created by scenarios so far. */
  readonly cursors: string[];
  withPlatform<T>(fx: E2eFixtures, fn: (p: PlatformHarness) => Promise<T>): Promise<T>;
  /** Block until `/v1/stream` is LISTENing (frames of probe events arrive). */
  awaitStreamReady(stream: StreamCapture, fx: E2eFixtures): Promise<void>;
  /** The user's agent.message event for a message id. */
  eventOf(userId: string, messageId: string): Promise<EventLogRow>;
  /** Wait for the task's workflow, then assert it ran (and its step ran) exactly once. */
  expectRanOnce(taskId: string): Promise<void>;
}

/** Build the scenario helpers for one suite. */
export function createScenarioKit(env: ScenarioEnv): ScenarioKit {
  const cursors: string[] = [];
  const setCursor = (name: string, lastEventId: string): Promise<unknown> => {
    const { admin } = env.pools();
    return admin.query(
      `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (name) DO UPDATE SET last_event_id = EXCLUDED.last_event_id`,
      [name, lastEventId],
    );
  };

  const scoped = (fx: E2eFixtures, failNth?: number): WorkflowStarter => {
    let n = 0;
    return {
      workflow: {
        start: (name, o) => {
          if (!fx.userIds.includes(o.args[0].userId)) return Promise.resolve({});
          n += 1;
          if (n === failNth) return Promise.reject(new Error('simulated crash'));
          return env.temporal().temporal.workflow.start(name, o);
        },
      },
    };
  };

  async function scenario(): Promise<Scenario> {
    const { admin, runtime } = env.pools();
    const fx = await seedFixtures(admin);
    const names = cursorNames(fx.suffix);
    const primed = ulid();
    for (const name of [names.router, names.agentMessages]) {
      await setCursor(name, primed);
      cursors.push(name);
    }
    const build = (temporal: WorkflowStarter, cursorName: string): SubscriberDeps => ({
      // Only this scenario's tenants: parallel DB test files share the event log (see #192).
      pool: scopePoolToTenants(runtime, fx.userIds),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: createRegistryAgents(admin, fx.userIds),
      temporal,
      logger: createLogger('e2e', 'silent'),
      cursorName,
    });
    const makeDelivery = (starter: WorkflowStarter = scoped(fx)): Subscriber =>
      createAgentMessageSubscriber(build(starter, names.agentMessages));
    const router = createSubscriber(build(scoped(fx), names.router));
    const delivery = makeDelivery();
    return {
      ...{ fx, names, router, delivery, makeDelivery },
      settle: () =>
        drainUntilStable([router, delivery], () => stateFingerprint(runtime, fx.userIds)),
    };
  }

  async function withPlatform<T>(
    fx: E2eFixtures,
    fn: (p: PlatformHarness) => Promise<T>,
  ): Promise<T> {
    const p = await startPlatformHarness(env.pools().reader, env.databaseUrl, fx);
    try {
      return await fn(p);
    } finally {
      await p.close();
    }
  }

  async function awaitStreamReady(stream: StreamCapture, fx: E2eFixtures): Promise<void> {
    await waitFor(
      async () => {
        const probe = await seedUserMessage(env.pools().admin, { userId: fx.u.id });
        try {
          await stream.waitForFrame((f) => f.event?.id === probe.eventId, 500);
          return true;
        } catch {
          return false;
        }
      },
      { what: 'stream LISTEN ready' },
    );
  }

  async function eventOf(userId: string, messageId: string): Promise<EventLogRow> {
    const events = await eventsByType(env.pools().runtime, userId, 'agent.message');
    const found = events.find((e) => e.payload['messageId'] === messageId);
    if (found === undefined) throw new Error(`no agent.message event for ${messageId}`);
    return found;
  }

  async function expectRanOnce(taskId: string): Promise<void> {
    const t = env.temporal();
    const doneCount = (): number =>
      t.record.statuses.filter((s) => s.taskId === taskId && s.status === 'done').length;
    await waitFor(() => doneCount() > 0, { what: `workflow of ${taskId}` });
    await waitFor(async () => (await t.countExecutions(taskId)) > 0, { what: 'execution' });
    expect(doneCount()).toBe(1);
    expect(t.record.steps.filter((s) => s.taskId === taskId)).toHaveLength(1);
    expect(await t.countExecutions(taskId)).toBe(1);
    const starts = t.record.starts.filter((s) => s.taskId === taskId);
    // Exactly one start was accepted; every further attempt (lookback re-reads) was rejected.
    expect(starts).toHaveLength(1);
    expect(new Set(starts.map((s) => s.workflowId))).toEqual(new Set([workflowIdFor(taskId)]));
  }

  return {
    ...{ scenario, scoped, setCursor, cursors, withPlatform },
    ...{ awaitStreamReady, eventOf, expectRanOnce },
  };
}
