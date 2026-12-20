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

export const KICKOFF = 'ask B something';
export const A_FOLLOW_UP = 'A has read the answer';
export const B_ANSWER = 'B answers: 42';
export const TAINT_LABEL = 'web';

export interface ReturnEnv {
  pools(): E2ePools;
  temporal(): E2eTemporal;
  guard: GuardStub;
  kit: ScenarioKit;
}

export interface ReturnScenario {
  s: Scenario;
  settle: () => Promise<void>;
  approvalCursor?: string;
}

export interface ReturnScenarioOptions {
  withApprovals?: boolean;
}

export interface ReplyOptions {
  taint?: readonly string[];
}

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

const REPLIES_AT_FOLLOW_UP = 3;

export async function startReturnTemporal(pools: E2ePools, guard: GuardStub): Promise<E2eTemporal> {
  const send = createSendAgentMessage({
    pool: pools.runtime,
    agents: createRegistryAgents(pools.admin),
    guard,
    newId: monotonicFactory(),
  });
  return startE2eTemporal({ sendAgentMessage: (input) => send(input) });
}

export function createUlidApprovalGuard(options: GuardStubOptions = {}): GuardStub {
  const inner = createGuardStub(options);
  const issued = new Map<string, string>();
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

export function createReturnKit(env: ReturnEnv): ReturnKit {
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

  const recordingReply =
    (base: StepScript, text: string, opts?: ReplyOptions): StepScript =>
    async (input) => {
      const result = await base(input);
      if (result.kind !== 'replied') return result;
      return { ...result, replyEventId: await writeReply(input, text, opts) };
    };

  const askerStep = (b: AgentFixture): StepScript =>
    recordingReply(
      (input) =>
        input.userText === KICKOFF
          ? sendsThenReplies([messageCall(b.handle, 'what is the answer?')])(input)
          : repliesWith()(input),
      A_FOLLOW_UP,
    );

  const answererStep = (opts?: ReplyOptions): StepScript =>
    recordingReply(repliesWith(), B_ANSWER, opts);

  const explicitStep = (a: AgentFixture): StepScript =>
    recordingReply(async (input) => {
      if (input.resume !== undefined) return repliesWith()(input);
      const first = (await agentMessages(env.pools().runtime, input.userId, a.id))[0];
      const call = messageCall(a.handle, 'explicit answer', ulid(), { in_reply_to: first?.id });
      return sendsThenReplies([call])(input);
    }, B_ANSWER);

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

  async function scenarioWithReturns(opts: ReturnScenarioOptions = {}): Promise<ReturnScenario> {
    const s = await env.kit.scenario();
    const { subs, names } = returnSubscribers(s, opts.withApprovals === true);
    env.kit.cursors.push(...names);
    await Promise.all(subs.map((r) => r.drain()));
    const settle = async (): Promise<void> => {
      await s.settle();
      await Promise.all(subs.map((r) => r.drain()));
      await s.settle();
    };
    return { s, settle, ...(opts.withApprovals ? { approvalCursor: names[2] } : {}) };
  }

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

  const runToFollowUp = (r: ReturnScenario, step: StepScript) =>
    runToReplies(r, step, REPLIES_AT_FOLLOW_UP);

  return {
    ...{ writeReply, recordingReply, askerStep, answererStep, explicitStep },
    ...{ scenarioWithReturns, runToReplies, runToFollowUp },
  };
}
