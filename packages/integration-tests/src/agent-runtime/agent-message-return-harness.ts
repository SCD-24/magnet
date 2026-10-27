/*
 * Shared plumbing of the answer-return E2Es (agent-message-return.e2e.db.test.ts and
 * agent-message-return-approval.e2e.db.test.ts): the stub steps of A (asks @B) and B (answers),
 * the agent.reply events they record, and a scenario that also runs the return subscribers.
 * Never imported by production code (excluded from the build).
 */
import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { monotonicFactory, ulid } from 'ulid';
import { createSendAgentMessage } from '../../../../services/agent-runtime/src/agent-message.js';
import {
  createGuardStub,
  createRegistryAgents,
  messageCall,
  repliesWith,
  scriptByAgent,
  sendsThenReplies,
  startE2eTemporal,
  waitFor,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type {
  E2eTemporal,
  GuardStub,
  GuardStubOptions,
  StepScript,
} from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import { agentMessages, eventsByType, seedUserMessage } from './agent-message-e2e-db-harness.js';
import type { AgentFixture, E2ePools } from './agent-message-e2e-db-harness.js';
import type { Scenario, ScenarioKit } from './agent-message-e2e-scenario-harness.js';
import {
  createAgentReplyReturnSubscriber,
  createTaskFailedReturnSubscriber,
} from '../../../../services/agent-runtime/src/agent-reply-return.js';
import { createHeldWakeApprovalSubscriber } from '../../../../services/agent-runtime/src/held-wake-approval-subscriber.js';
import { scopePoolToTenants } from '../../../../services/agent-runtime/src/tenant-agents-harness.js';
import type {
  Subscriber,
  SubscriberDeps,
} from '../../../../services/agent-runtime/src/subscriber.js';

/** What A's first task is told; the asker step messages @B only for this text. */
export const KICKOFF = 'ask B something';
/** The text of A's follow-up reply, written when A is woken by the returned answer. */
export const A_FOLLOW_UP = 'A has read the answer';
/** The text of B's final answer. */
export const B_ANSWER = 'B answers: 42';
/** A taint label that makes B's answer a held return when the Guard ASKs about tainted turns. */
export const TAINT_LABEL = 'web';

/** Live handles of the suite, read lazily because they are created in `beforeAll`. */
export interface ReturnEnv {
  pools(): E2ePools;
  temporal(): E2eTemporal;
  guard: GuardStub;
  kit: ScenarioKit;
}

/** A return scenario: the base scenario plus a settle that also drains the return subscribers. */
export interface ReturnScenario {
  s: Scenario;
  settle: () => Promise<void>;
  /** Cursor name of the held-wake approval subscriber; undefined without `withApprovals`. */
  approvalCursor?: string;
}

/** Options of {@link ReturnKit.scenarioWithReturns}. */
export interface ReturnScenarioOptions {
  /** Also run the held-wake approval subscriber (it returns an answer once its hold is approved). */
  withApprovals?: boolean;
}

/** Options of {@link ReturnKit.recordingReply}. */
export interface ReplyOptions {
  /** Taint labels of the replying round, as the worker records them on the agent.reply event. */
  taint?: readonly string[];
}

/** Helpers bound to one suite's pools, Temporal environment, Guard stub and scenario kit. */
export interface ReturnKit {
  writeReply(input: Parameters<StepScript>[0], text: string, opts?: ReplyOptions): Promise<string>;
  recordingReply(base: StepScript, text: string, opts?: ReplyOptions): StepScript;
  askerStep(b: AgentFixture): StepScript;
  answererStep(opts?: ReplyOptions): StepScript;
  explicitStep(a: AgentFixture): StepScript;
  scenarioWithReturns(opts?: ReturnScenarioOptions): Promise<ReturnScenario>;
  runToReplies(
    r: ReturnScenario,
    step: StepScript,
    count: number,
  ): Promise<{ a: AgentFixture; b: AgentFixture; threadId: string }>;
  runToFollowUp(
    r: ReturnScenario,
    step: StepScript,
  ): Promise<{ a: AgentFixture; b: AgentFixture; threadId: string }>;
}

/** Number of agent.reply events once A's follow-up exists: A's ask, B's answer, A's follow-up. */
const REPLIES_AT_FOLLOW_UP = 3;

/**
 * Start Temporal with the real DB-backed sendAgentMessage activity (the return E2Es' beforeAll).
 * @param pools - the suite's pools.
 * @param guard - the Policy Guard stub the send activity asks.
 */
export async function startReturnTemporal(pools: E2ePools, guard: GuardStub): Promise<E2eTemporal> {
  const send = createSendAgentMessage({
    pool: pools.runtime,
    agents: createRegistryAgents(pools.admin),
    guard,
    newId: monotonicFactory(),
  });
  return startE2eTemporal({ sendAgentMessage: (input) => send(input) });
}

/**
 * A Guard stub whose ASK outcomes carry a ULID approval id, as the real Guard's do (the dropped
 * payload's approvalId must be one; createGuardStub's own `approval-<requestId>` is not).
 * @param options - the stub's decision rule.
 */
export function createUlidApprovalGuard(options: GuardStubOptions = {}): GuardStub {
  const inner = createGuardStub(options);
  const issued = new Map<string, string>(); // stub approval id -> ULID approval id
  const stubIdOf = (approvalId: string): string | undefined =>
    [...issued].find(([, id]) => id === approvalId)?.[0];
  return {
    calls: inner.calls,
    get callCount() {
      return inner.callCount;
    },
    get asked() {
      return inner.asked.map((id) => issued.get(id) ?? id);
    },
    async proposeAction(req) {
      const out = await inner.proposeAction(req);
      if (out.outcome !== Outcome.ASK) return out;
      if (!issued.has(out.approvalId)) issued.set(out.approvalId, ulid());
      return { ...out, approvalId: issued.get(out.approvalId) ?? '' };
    },
    approve: (approvalId) => inner.approve(stubIdOf(approvalId) ?? approvalId),
    reset() {
      inner.reset();
      issued.clear();
    },
  };
}

/**
 * Scope a pool for the held-wake approval subscriber to a set of tenants. Its event read is not
 * a selectEventsSql query, which scopePoolToTenants rejects, so that one read is scoped here;
 * everything else is scoped as in the other subscribers.
 * @param pool - the runtime_service pool.
 * @param userIds - the only tenants whose approvals the subscriber may read.
 */
export function scopeApprovalPool(pool: pg.Pool, userIds: readonly string[]): pg.Pool {
  const scoped = scopePoolToTenants(pool, userIds);
  const APPROVAL_READ =
    /^SELECT id, user_id, payload, type FROM event_log\.event\s+WHERE \(\$1::text IS NULL OR id > \$1\) AND \(/;
  const query = (text: unknown, params: unknown): unknown => {
    if (typeof text !== 'string' || !APPROVAL_READ.test(text)) {
      return (scoped.query as (t: unknown, p: unknown) => unknown)(text, params);
    }
    const only = text.replace('AND (', 'AND user_id = ANY($2::text[]) AND (');
    return pool.query(only, [...(params as unknown[]), [...userIds]]);
  };
  return new Proxy(scoped, {
    get(target, prop) {
      if (prop === 'query') return query;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

/** Build the return-scenario helpers for one suite. */
export function createReturnKit(env: ReturnEnv): ReturnKit {
  /** Insert an agent.reply event as the worker's step does; returns its id. */
  async function writeReply(
    input: Parameters<StepScript>[0],
    text: string,
    opts: ReplyOptions = {},
  ): Promise<string> {
    const id = ulid();
    const { taskId, userId, agentId, threadId } = input;
    const taint = opts.taint === undefined ? {} : { taint: opts.taint };
    const payload = JSON.stringify({ taskId, threadId, agentId, text, ...taint });
    await withUserContext(env.pools().admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, $3, 'agent.reply', $4, now(), $5, 'agent-worker', 'untrusted')`,
        [id, agentId, taskId, payload, userId],
      ),
    );
    return id;
  }

  /** A step that also records the agent.reply event of the reply it ends with. */
  const recordingReply =
    (base: StepScript, text: string, opts?: ReplyOptions): StepScript =>
    async (input) => {
      const result = await base(input);
      if (result.kind !== 'replied') return result;
      return { ...result, replyEventId: await writeReply(input, text, opts) };
    };

  /** A's step: asks @B once (its first task), then replies; a follow-up task just replies. */
  const askerStep = (b: AgentFixture): StepScript =>
    recordingReply(
      (input) =>
        input.userText === KICKOFF
          ? sendsThenReplies([messageCall(b.handle, 'what is the answer?')])(input)
          : repliesWith()(input),
      A_FOLLOW_UP,
    );

  /** B answers in text only (the auto-return case); `taint` makes the answer a tainted one. */
  const answererStep = (opts?: ReplyOptions): StepScript =>
    recordingReply(repliesWith(), B_ANSWER, opts);

  /** B answers explicitly with send_agent_message in_reply_to the first message, then replies. */
  const explicitStep = (a: AgentFixture): StepScript =>
    recordingReply(async (input) => {
      if (input.resume !== undefined) return repliesWith()(input);
      const first = (await agentMessages(env.pools().runtime, input.userId, a.id))[0];
      const call = messageCall(a.handle, 'explicit answer', ulid(), { in_reply_to: first?.id });
      return sendsThenReplies([call])(input);
    }, B_ANSWER);

  /** The subscribers of a scenario's tenants: both return routers, and optionally approvals. */
  function returnSubscribers(
    s: Scenario,
    withApprovals: boolean,
  ): { subs: Subscriber[]; names: string[] } {
    const { admin, runtime } = env.pools();
    const deps = (cursorName: string, scope = scopePoolToTenants): SubscriberDeps => ({
      pool: scope(runtime, s.fx.userIds),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: createRegistryAgents(admin, s.fx.userIds),
      temporal: { workflow: { start: () => Promise.resolve({}) } },
      logger: createLogger('e2e', 'silent'),
      guard: env.guard,
      cursorName,
    });
    const names = ['return', 'return-failed', ...(withApprovals ? ['return-approval'] : [])].map(
      (n) => `e2e-${n}-${s.fx.suffix}`,
    );
    const makers = [
      createAgentReplyReturnSubscriber,
      createTaskFailedReturnSubscriber,
      ...(withApprovals ? [createHeldWakeApprovalSubscriber] : []),
    ];
    const subs = makers.map((make, i) =>
      make(
        deps(
          names[i] ?? '',
          make === createHeldWakeApprovalSubscriber ? scopeApprovalPool : undefined,
        ),
      ),
    );
    return { subs, names };
  }

  /** A scenario plus the return subscribers, their cursors primed at now. */
  async function scenarioWithReturns(opts: ReturnScenarioOptions = {}): Promise<ReturnScenario> {
    const s = await env.kit.scenario();
    const { subs, names } = returnSubscribers(s, opts.withApprovals === true);
    env.kit.cursors.push(...names);
    await Promise.all(subs.map((r) => r.drain())); // seeds the cursors before any event
    const settle = async (): Promise<void> => {
      await s.settle();
      await Promise.all(subs.map((r) => r.drain()));
      await s.settle();
    };
    return { s, settle, ...(opts.withApprovals ? { approvalCursor: names[2] } : {}) };
  }

  /** Run until `count` agent.reply events exist, then settle so a wrongly written return shows. */
  async function runToReplies(
    r: ReturnScenario,
    step: StepScript,
    count: number,
  ): Promise<{ a: AgentFixture; b: AgentFixture; threadId: string }> {
    const { a, b } = { a: r.s.fx.u.agents.x, b: r.s.fx.u.agents.y };
    env.temporal().setStep(scriptByAgent({ [a.id]: askerStep(b), [b.id]: step }));
    const { threadId } = await seedUserMessage(env.pools().admin, {
      ...{ userId: r.s.fx.u.id, text: KICKOFF, targetAgentId: a.id },
    });
    const replies = async (): Promise<number> =>
      (await eventsByType(env.pools().runtime, r.s.fx.u.id, 'agent.reply')).length;
    await waitFor(async () => (await r.settle(), (await replies()) >= count), {
      what: `${String(count)} agent.reply events`,
    });
    await r.settle();
    return { a, b, threadId };
  }

  /** Run until A's follow-up reply exists, then settle. */
  const runToFollowUp = (r: ReturnScenario, step: StepScript) =>
    runToReplies(r, step, REPLIES_AT_FOLLOW_UP);

  return {
    ...{ writeReply, recordingReply, askerStep, answererStep, explicitStep },
    ...{ scenarioWithReturns, runToReplies, runToFollowUp },
  };
}
