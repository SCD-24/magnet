import { ModelTierChoice } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { Outcome, TaskClass } from '@magnet/guard-proto';
import type { ActionKind, ActionOutcome } from '@magnet/guard-proto';
import {
  canonicalize,
  SPAWN_SUBAGENT_ACTION_KIND,
  SPAWN_SUBAGENT_TOOL_REF,
} from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import { noteGuardFailure } from './guard-error.js';
import { activeVersionOf } from './routing.js';
import { checks } from './sub-agent-checks.js';
import type pg from 'pg';
import { insertSubAgent, subAgentExists } from './sub-agent-insert.js';
import { reviewStartRefusal } from './sub-agent-review.js';
import { canonicalTools, rejected, sha256 } from './sub-agent-types.js';
import { insertWaveWidth } from './sub-agent-wave.js';
import type {
  ModelRouter,
  ModelSourceName,
  Parent,
  RouteModelAnswer,
  RouteModelInput,
  RouteTierInput,
  SubAgentDeps,
  SubAgentModel,
} from './sub-agent-types.js';

export type { CeilingTool, ModelRouter, SubAgentDeps, SubAgentLimits } from './sub-agent-types.js';

/**
 * Guard arguments: hashes and grants in canonical JSON (RFC 8785), which the Guard requires byte
 * for byte; a granted tool is an object, so its keys are ordered by the canonicalizer and not by
 * hand. The brief never leaves.
 * @param call - the validated spawn input.
 * @param review - the plan review the spawn starts the reviewer of, when it is one.
 * @returns the bytes proposed to the Guard.
 */
export function guardArguments(call: SpawnToolInput, review?: { reviewId: string }): Uint8Array {
  const args = {
    brief_sha256: sha256(call.brief),
    isolation: call.isolation ?? null,
    name_sha256: sha256(call.name),
    skills: [...call.skills].sort(),
    tools: canonicalTools(call.tools),
    // Only a call that names a plan task carries it, so any other hashes as before.
    ...(call.plan_task === undefined
      ? {}
      : { plan_task: { plan: call.plan_task.plan, task: call.plan_task.task } }),
    // Only a review spawn carries its review, so any other hashes as before.
    ...(review === undefined ? {} : { review_id: review.reviewId }),
    // Only a call that names a repo carries it, so any other hashes as before.
    ...(call.repo === undefined ? {} : { repo: call.repo }),
  };
  return canonicalize(args);
}

function verdictOf(out: ActionOutcome): PrepareSubAgentResult | undefined {
  if (out.outcome === Outcome.ALLOW) return undefined;
  if (out.outcome === Outcome.ASK) {
    return out.approvalId === ''
      ? rejected('approval unavailable')
      : { status: 'awaiting_approval', approvalId: out.approvalId };
  }
  const name = Outcome[out.outcome] ?? 'UNKNOWN';
  return rejected(`sub-agent not permitted (${name}): ${out.reason}`);
}

async function askGuard(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  call: SpawnToolInput,
): Promise<PrepareSubAgentResult | undefined> {
  const out = await deps.guard
    .proposeAction({
      requestId: input.requestId,
      taskId: input.taskId,
      agentId: input.parentAgentId,
      definitionVersion: input.definitionVersion,
      // The generated stubs may not carry SPAWN_SUBAGENT yet; the wire value is 8.
      kind: SPAWN_SUBAGENT_ACTION_KIND as ActionKind,
      toolRef: SPAWN_SUBAGENT_TOOL_REF,
      arguments: guardArguments(call, input.review),
      destination: `agent:${input.parentAgentId}`,
      credentialHandle: '',
      taint: input.taint ?? [],
      justification: '',
    })
    .catch((error: unknown) => {
      noteGuardFailure(error, deps.alerts, { requestId: input.requestId });
      throw error;
    });
  return verdictOf(out);
}

/** How long the runtime waits for RouteModel before running the sub-agent on its parent's model. */
export const ROUTE_MODEL_TIMEOUT_MS = 5_000;

/** Tier names in the order they are offered to RouteModel. */
const TIER_ORDER = ['fast', 'balanced', 'deep'] as const;

const MODEL_SOURCES: readonly string[] = ['decision', 'rule', 'parent'];

const TASK_CLASSES: Readonly<Record<string, TaskClass>> = {
  coordinator: TaskClass.COORDINATOR,
  triage: TaskClass.TRIAGE,
};

const SELECT_ROUTING = `SELECT tiers, decider_source, decider_provider, decider_model, allow_stronger
  FROM runtime.user_model_routing WHERE user_id = $1`;

const SELECT_PARENT_MODEL =
  'SELECT model_provider, model_id FROM runtime.sub_agent WHERE child_task_id = $1';

const INSERT_MODEL_CALL = `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

const MODEL_CALL_EVENT = { type: 'step.model_call', source: 'agent-runtime', trust: 'untrusted' };

interface RoutingRow {
  tiers: unknown;
  decider_source: string | null;
  decider_provider: string | null;
  decider_model: string | null;
  allow_stronger: boolean;
}

/** The parent's effective model: a provider/model pair, or ('', '') and its task class. */
interface ParentModel {
  provider: string;
  model: string;
  taskClass: TaskClass;
}

/** What routing reads before it decides. */
interface RoutingState {
  /** A sub-agent already exists for the request: the insert returns it, nothing is decided. */
  exists: boolean;
  routing: RoutingRow | undefined;
  /** The spawning sub-agent's own stored pair, when it has one. */
  stored: { provider: string; model: string } | undefined;
}

interface Routing {
  row: RoutingRow;
  parent: ParentModel;
  hint: string | null;
}

const filled = (v: string | null | undefined): v is string =>
  v !== null && v !== undefined && v !== '';

async function storedPair(c: pg.PoolClient, taskId: string): Promise<RoutingState['stored']> {
  const res = await c.query<{ model_provider: string | null; model_id: string | null }>(
    SELECT_PARENT_MODEL,
    [taskId],
  );
  const row = res.rows[0];
  if (row === undefined || !filled(row.model_provider) || !filled(row.model_id)) return undefined;
  return { provider: row.model_provider, model: row.model_id };
}

async function readRoutingState(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
  parent: Parent,
): Promise<RoutingState> {
  if (await subAgentExists(c, input))
    return { exists: true, routing: undefined, stored: undefined };
  const routing = (await c.query<RoutingRow>(SELECT_ROUTING, [input.userId])).rows[0];
  const stored = parent.sub === undefined ? undefined : await storedPair(c, input.taskId);
  return { exists: false, routing, stored };
}

/** The direct parent's pair: its stored sub-agent pair, else its agent's spec.model, else its class. */
async function parentModelOf(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  stored: RoutingState['stored'],
): Promise<ParentModel> {
  if (stored !== undefined) return { ...stored, taskClass: TaskClass.UNSPECIFIED };
  const agent = await deps.agents.getAgent({ userId: input.userId, agentId: input.parentAgentId });
  const taskClass = TASK_CLASSES[agent.modelClass ?? ''] ?? TaskClass.UNSPECIFIED;
  if (!filled(agent.modelProvider) || !filled(agent.modelId)) {
    return { provider: '', model: '', taskClass };
  }
  return { provider: agent.modelProvider, model: agent.modelId, taskClass };
}

/** The model of a sub-agent that runs on its parent's model; a class-only parent has no pair. */
function parentChoice(parent: ParentModel | undefined, hint: string | null): SubAgentModel {
  const provider = filled(parent?.provider) ? parent.provider : null;
  const model = filled(parent?.model) ? parent.model : null;
  return {
    ...{ tier: null, provider, model, source: 'parent', complexityHint: hint },
    ...{ decisionMs: null, confidence: null },
  };
}

/** RouteModel's decider: `typesafe:<m>`, `openrouter:<m>`, `chat:<p>:<m>`; '' when unset. */
function deciderOf(row: RoutingRow): string {
  const { decider_source: source, decider_provider: provider, decider_model: model } = row;
  if (!filled(source) || !filled(model)) return '';
  if (source !== 'chat') return `${source}:${model}`;
  return filled(provider) ? `chat:${provider}:${model}` : '';
}

/** The user's tiers in tier order; entries that are not a provider/model pair are skipped. */
function tiersOf(raw: unknown): RouteTierInput[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const map = raw as Record<string, unknown>;
  return TIER_ORDER.flatMap((name) => {
    const parsed = ModelTierChoice.safeParse(map[name]);
    return parsed.success ? [{ name, ...parsed.data }] : [];
  });
}

function routeRequest(input: PrepareSubAgentInput, call: SpawnToolInput, r: Routing) {
  return {
    ...{ userId: input.userId, tiers: tiersOf(r.row.tiers), decider: deciderOf(r.row) },
    ...{ parentProvider: r.parent.provider, parentModel: r.parent.model },
    ...{ taskClass: r.parent.taskClass, complexityHint: r.hint ?? '', brief: call.brief },
    ...{ grantedToolNames: canonicalTools(call.tools).map((t) => t.tool_id) },
    allowStronger: r.row.allow_stronger,
  };
}

/** RouteModel's answer, or undefined (logged, never the brief) when it failed or timed out. */
async function askRouter(
  deps: SubAgentDeps,
  router: ModelRouter,
  req: RouteModelInput,
): Promise<RouteModelAnswer | undefined> {
  try {
    return await router.routeModel(req, { timeoutMs: ROUTE_MODEL_TIMEOUT_MS });
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.logger?.warn(
      { event: 'sub_agent.route_failed', userId: req.userId, reason },
      'model routing failed; the sub-agent runs on its parent model',
    );
    return undefined;
  }
}

const hasUsage = (a: RouteModelAnswer): boolean =>
  a.decisionInputTokens + a.decisionOutputTokens > 0 || Number(a.decisionCostUsdMicros) > 0;

/** The step.model_call payload of one decision call, in the agent-worker's shape. */
function modelCallPayload(input: PrepareSubAgentInput, row: RoutingRow, a: RouteModelAnswer) {
  const provider = row.decider_provider ?? row.decider_source ?? '';
  const model = row.decider_model ?? '';
  const usage = { inputTokens: a.decisionInputTokens, outputTokens: a.decisionOutputTokens };
  const tokens = { ...usage, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 };
  // int64 micros are far below 2^53, and bigint cannot be JSON-serialised.
  const cost = {
    costUsdMicros: Number(a.decisionCostUsdMicros),
    pricingKnown: a.decisionPricingKnown,
  };
  const byModel = [{ provider, model, ...tokens, ...cost }];
  return { taskId: input.taskId, provider, model, ...tokens, byModel, ...cost };
}

/** Append the decision's usage on the parent task; a failure is logged and never blocks a spawn. */
async function recordDecision(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  row: RoutingRow,
  a: RouteModelAnswer,
): Promise<void> {
  if (!hasUsage(a)) return;
  const payload = JSON.stringify(modelCallPayload(input, row, a));
  const { type, source, trust } = MODEL_CALL_EVENT;
  const ids = [deps.newId(), input.parentAgentId, input.taskId];
  await withUserContext(deps.pool, input.userId, (c) =>
    c.query(INSERT_MODEL_CALL, [...ids, type, payload, input.userId, source, trust]),
  ).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    deps.logger?.warn({ event: 'sub_agent.route_usage_failed', reason }, 'decision usage lost');
  });
}

/** The stored choice of a valid answer; undefined for an answer the row cannot hold. */
function answerChoice(a: RouteModelAnswer, hint: string | null): SubAgentModel | undefined {
  if (!filled(a.provider) || !filled(a.model) || !MODEL_SOURCES.includes(a.source))
    return undefined;
  return {
    ...{ tier: filled(a.tier) ? a.tier : null, provider: a.provider, model: a.model },
    ...{ source: a.source as ModelSourceName, complexityHint: hint },
    ...{ decisionMs: a.decisionMs, confidence: a.confidence },
  };
}

async function routed(
  deps: SubAgentDeps,
  router: ModelRouter,
  ctx: { input: PrepareSubAgentInput; call: SpawnToolInput },
  r: Routing,
): Promise<SubAgentModel> {
  const answer = await askRouter(deps, router, routeRequest(ctx.input, ctx.call, r));
  if (answer === undefined) return parentChoice(r.parent, r.hint);
  await recordDecision(deps, ctx.input, r.row, answer);
  return answerChoice(answer, r.hint) ?? parentChoice(r.parent, r.hint);
}

/**
 * The model a new sub-agent runs on. No routing row (or no gateway) runs it on its direct
 * parent's pair; otherwise RouteModel decides, capped by that pair. Routing never blocks a spawn:
 * a gateway error or timeout also falls back to the parent's pair. A retry of a request whose
 * sub-agent exists decides nothing (the insert returns the stored row).
 */
async function chooseModel(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  checked: { call: SpawnToolInput; parent: Parent },
): Promise<SubAgentModel> {
  const state = await withUserContext(deps.pool, input.userId, (c) =>
    readRoutingState(c, input, checked.parent),
  );
  const hint = checked.call.complexity ?? null;
  if (state.exists) return parentChoice(undefined, hint);
  const parent = await parentModelOf(deps, input, state.stored);
  const router = deps.modelGateway;
  if (state.routing === undefined || router === undefined) return parentChoice(parent, hint);
  return routed(deps, router, { input, call: checked.call }, { row: state.routing, parent, hint });
}

const REVIEW_REFUSED = 'SELECT runtime.plan_review_refused($1, $2)';

/**
 * Mark the review of a refused review spawn failed, in a user transaction of its own. A failure
 * is logged and never changes the prepare result.
 */
async function markReviewRefused(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  reviewId: string,
): Promise<void> {
  await withUserContext(deps.pool, input.userId, (c) =>
    c.query(REVIEW_REFUSED, [input.taskId, reviewId]),
  ).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    deps.logger?.warn({ event: 'review.refuse_mark_failed', reason }, 'review not marked refused');
  });
}

/** One prepare: the checks, the Guard, the model choice and the insert transaction. */
async function prepared(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
): Promise<PrepareSubAgentResult> {
  const checked = await checks(deps, input);
  if ('status' in checked) return checked;
  const refused = await askGuard(deps, input, checked.call);
  if (refused !== undefined) return refused;
  const version = await activeVersionOf(deps, input.userId, input.parentAgentId);
  const model = await chooseModel(deps, input, checked);
  const wave = await insertWaveWidth(deps, input, checked);
  const inserted = withUserContext(deps.pool, input.userId, (c) =>
    insertSubAgent(c, deps, { ...checked, input, version, model, ...wave }),
  );
  return checked.review === undefined ? inserted : inserted.catch(reviewStartRefusal);
}

/**
 * Build the prepareSubAgent activity: validate the model input, refuse a folder of its own when
 * no workspace client is configured, an unknown task, a room, a spawn past the depth limit, tools
 * or skills outside the parent's current grants and a plan task whose plan has no usable branch
 * for its worktree; ask the Guard (SPAWN_SUBAGENT, hashes only) under the stable request id;
 * choose the sub-agent's model (see chooseModel); then in one transaction under a per-root
 * advisory lock refuse a second sub-agent sharing the parent's files in one repo, re-check the
 * root task's total and running counts (refusing, never queueing, at either limit) and insert the
 * child task and the sub-agent row with its model. No VM call happens here: a sub-agent with a
 * folder of its own is stored 'pending' and its result carries `workspace: 'pending'`, so the
 * parent's workflow has the folder made (prepareSubAgentWorkspace) before it starts the child.
 * Retries with the same request id return the same sub-agent, whatever the counts. The child
 * workflow is started by the parent's workflow. A plan review (`input.review`) is prepared from the review row and
 * never from the model input; a rejected one marks its review failed (plan_review_refused).
 * @param deps - pool, registry, Guard client, id generator, limits and model gateway.
 */
export function prepareSubAgent(
  deps: SubAgentDeps,
): (input: PrepareSubAgentInput) => Promise<PrepareSubAgentResult> {
  return async (input) => {
    const result = await prepared(deps, input);
    if (input.review !== undefined && result.status === 'rejected') {
      await markReviewRefused(deps, input, input.review.reviewId);
    }
    return result;
  };
}
