import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import {
  DEFAULT_AGENT_MESSAGE_LIMITS,
  MAX_AGENT_MESSAGE_TEXT_BYTES,
  MAX_DELEGATION_DEPTH,
  delegateToolInputSchema,
  originField,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageLimits,
  DelegateToolInput,
  PrepareDelegationInput,
  PrepareDelegationResult,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { nextHop } from './agent-message-caps.js';
import { frameAgentMessage } from './agent-message-frame.js';
import { delegateArguments, proposeDelegate } from './agent-message-guard.js';
import type { GuardClient } from './agent-message-guard.js';
import { resolveRecipient } from './agent-message-recipients.js';
import type { HandleResolver } from './agent-message-recipients.js';
import { writeReturnMessageTx } from './agent-message-write.js';
import type { Lineage, WriteArgs } from './agent-message-write.js';
import { createDelegatedTask } from './agent-wake.js';
import { noteGuardFailure } from './guard-error.js';
import type { AlertRecorder } from './guard-error.js';
import {
  ROOM_DELEGATE_NOT_LEAD,
  ROOM_DELEGATE_NOT_MEMBER,
  ROOM_DELEGATION_DEPTH_EXCEEDED,
  delegatedFromRoomTooDeep,
  isOtherMember,
  roomDelegationFacts,
} from './room-delegation.js';
import type { RoomDelegationFacts } from './room-delegation.js';
import type { RoomInfo } from './room-routing.js';
import { pinnableVersionOf } from './routing-version.js';
import { MissingActiveVersionError } from './routing-version.js';

/** Registry surface of the delegation activities (owner-scoped). */
export interface DelegationAgents extends HandleResolver {
  /** The agent's active definition: its version, handle and delegation targets. */
  getAgent(req: { userId: string; agentId: string }): Promise<{
    definitionVersion?: string;
    handle?: string;
    canDelegateTo?: string[];
  }>;
}

/** Dependencies of the prepareDelegation activity. */
export interface DelegationDeps {
  pool: pg.Pool;
  agents: DelegationAgents;
  /** Policy Guard (mTLS as the agent runtime workload). */
  guard: GuardClient;
  newId: () => string;
  /** Hop cap; the contract defaults apply when unset. */
  limits?: AgentMessageLimits;
  /** Receives agent_wake.guard_unauthenticated when the Guard refuses the runtime's credential. */
  alerts?: AlertRecorder;
}

/** The coordinator task a delegation is made from. */
interface Parent {
  hop: number;
  correlationId: string | null;
  depth: number;
  /** The coordinator's thread (from its source event); undefined when unknown. */
  threadId: string | undefined;
}

/** A delegation cleared by every check: the parsed call, its delegate and the coordinator. */
interface Plan {
  input: PrepareDelegationInput;
  call: DelegateToolInput;
  recipientId: string;
  senderHandle: string | undefined;
  parent: Parent;
}

/** The delegation row as stored (the first one on a retry). */
interface Written {
  messageId: string;
  eventId: string;
  hop: number;
  correlationId: string;
}

const PRIORITY = 'normal';
const NOT_STARTED = 'delegation could not be started';
const NO_VERSION = 'recipient agent has no active version; delegation not started';

/** Rolls the delegation transaction back: the task holding its key is not this parent's child. */
class ForeignTaskError extends Error {}

const SELECT_PARENT = `SELECT t.hop, t.correlation_id, t.delegation_depth,
    e.payload->>'threadId' AS thread_id
  FROM runtime.task t LEFT JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2`;

const SELECT_WRITTEN =
  'SELECT event_id, hop, correlation_id FROM runtime.agent_message WHERE id = $1';

const rejected = (error: string): PrepareDelegationResult => ({ status: 'rejected', error });

/** The text the delegation row stores and the delegate reads: the task, then its criteria. */
export function delegationText(call: DelegateToolInput): string {
  const criteria = call.acceptance_criteria;
  return criteria === undefined ? call.task : `${call.task}\n\nAcceptance criteria:\n${criteria}`;
}

/** The coordinator task; undefined when it is not the sender's. */
async function loadParent(
  pool: pg.Pool,
  input: PrepareDelegationInput,
): Promise<Parent | undefined> {
  return withUserContext(pool, input.userId, async (c) => {
    const res = await c.query<{
      hop: number;
      correlation_id: string | null;
      delegation_depth: number;
      thread_id: string | null;
    }>(SELECT_PARENT, [input.taskId, input.senderAgentId]);
    const row = res.rows[0];
    if (row === undefined) return undefined;
    const threadId = row.thread_id ?? undefined;
    return {
      hop: row.hop,
      correlationId: row.correlation_id,
      depth: row.delegation_depth,
      threadId,
    };
  });
}

/** A delegate cleared by the target checks, and the sender's handle. */
type Target = { recipientId: string; senderHandle: string | undefined };

/** The delegate's id and the sender's handle, or why the target is refused (1:1 rules). */
async function checkTarget(
  deps: DelegationDeps,
  input: PrepareDelegationInput,
  call: DelegateToolInput,
): Promise<Target | PrepareDelegationResult> {
  const recipientId = await resolveRecipient(deps.agents, input.userId, call.recipient);
  if (recipientId === undefined) return rejected('unknown recipient agent');
  if (recipientId === input.senderAgentId) return rejected('cannot delegate a task to yourself');
  const sender = await deps.agents.getAgent({ userId: input.userId, agentId: input.senderAgentId });
  if (!(sender.canDelegateTo ?? []).includes(recipientId)) {
    return rejected('recipient is not one of your delegation targets');
  }
  return { recipientId, senderHandle: sender.handle };
}

/**
 * The room rules in place of the 1:1 ones: only the room's current lead delegates, and only to
 * another current member; canDelegateTo does not apply.
 */
async function checkRoomTarget(
  deps: DelegationDeps,
  input: PrepareDelegationInput,
  call: DelegateToolInput,
  room: RoomInfo,
): Promise<Target | PrepareDelegationResult> {
  if (room.leadAgentId !== input.senderAgentId) return rejected(ROOM_DELEGATE_NOT_LEAD);
  const recipientId = await resolveRecipient(deps.agents, input.userId, call.recipient);
  if (!isOtherMember(room, input.senderAgentId, recipientId)) {
    return rejected(ROOM_DELEGATE_NOT_MEMBER);
  }
  const sender = await deps.agents.getAgent({ userId: input.userId, agentId: input.senderAgentId });
  return { recipientId, senderHandle: sender.handle };
}

/** The target checks of the coordinator's place: a room's rules, else the 1:1 ones. */
async function checkPlace(
  deps: DelegationDeps,
  input: PrepareDelegationInput,
  call: DelegateToolInput,
  facts: RoomDelegationFacts,
): Promise<Target | PrepareDelegationResult> {
  if (facts.room !== undefined) return checkRoomTarget(deps, input, call, facts.room);
  if (delegatedFromRoomTooDeep(facts.parentInRoom)) return rejected(ROOM_DELEGATION_DEPTH_EXCEEDED);
  return checkTarget(deps, input, call);
}

/** Why the coordinator may not delegate (depth, hop, size); undefined when it may. */
function checkLimits(
  deps: DelegationDeps,
  call: DelegateToolInput,
  parent: Parent,
): string | undefined {
  if (parent.depth + 1 > MAX_DELEGATION_DEPTH) {
    return `delegation depth limit of ${String(MAX_DELEGATION_DEPTH)} reached`;
  }
  const maxHops = (deps.limits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  if (nextHop(parent) > maxHops)
    return `hop_limit: agent message limit of ${String(maxHops)} reached`;
  const bytes = new TextEncoder().encode(delegationText(call)).length;
  if (bytes > MAX_AGENT_MESSAGE_TEXT_BYTES) {
    return `task and acceptance criteria exceed ${String(MAX_AGENT_MESSAGE_TEXT_BYTES)} bytes`;
  }
  return undefined;
}

/** The non-ALLOW Guard outcomes as results; undefined on ALLOW. */
function verdictOf(out: ActionOutcome): PrepareDelegationResult | undefined {
  if (out.outcome === Outcome.ALLOW) return undefined;
  if (out.outcome === Outcome.ASK) {
    return out.approvalId === ''
      ? rejected('approval unavailable')
      : { status: 'awaiting_approval', approvalId: out.approvalId };
  }
  const name = Outcome[out.outcome] ?? 'UNKNOWN';
  return rejected(`delegation not permitted (${name}): ${out.reason}`);
}

/** Ask the Guard (DELEGATE, hashes only) under the stable request id; undefined on ALLOW. */
async function askGuard(
  deps: DelegationDeps,
  plan: Plan,
): Promise<PrepareDelegationResult | undefined> {
  const { input, call, recipientId } = plan;
  const args = delegateArguments(recipientId, call.task, call.acceptance_criteria);
  const out = await proposeDelegate(deps.guard, input, recipientId, args).catch(
    (error: unknown) => {
      noteGuardFailure(error, deps.alerts, {
        requestId: input.requestId,
        recipientAgentId: recipientId,
      });
      throw error;
    },
  );
  return verdictOf(out);
}

/** The delegation row: sent by the coordinator into a new child thread (its own id). */
function writeArgsOf(deps: DelegationDeps, plan: Plan): WriteArgs {
  const { input, call, recipientId, parent } = plan;
  const messageId = deps.newId();
  const threadId = input.threadId ?? parent.threadId;
  return {
    input: {
      ...{ userId: input.userId, taskId: input.taskId, senderAgentId: input.senderAgentId },
      ...{ definitionVersion: input.definitionVersion, requestId: input.requestId, input: {} },
      ...(input.taint === undefined || input.taint.length === 0 ? {} : { taint: input.taint }),
      ...originField(input.origin),
      // The coordinator's thread, where the delegation and its result are shown.
      ...(threadId === undefined ? {} : { threadId }),
    },
    ...{ msg: { text: delegationText(call), in_reply_to: null }, recipientId, priority: PRIORITY },
    ...{ roomId: null, ids: { messageId, eventId: deps.newId(), rootId: messageId } },
    kind: 'delegation',
  };
}

/** The delegation row's lineage: its own new thread in the coordinator's conversation. */
function delegationLineage(plan: Plan, messageId: string): Lineage {
  const correlationId = plan.parent.correlationId ?? messageId;
  return { threadId: messageId, correlationId, hop: nextHop(plan.parent), inReplyTo: null };
}

/** The delegation row as stored (the first one on a retry), read on the caller's transaction. */
async function readWritten(c: pg.PoolClient, messageId: string): Promise<Written> {
  const found = await c.query<{ event_id: string; hop: number; correlation_id: string }>(
    SELECT_WRITTEN,
    [messageId],
  );
  const row = found.rows[0];
  if (row === undefined) throw new Error('delegation message not found');
  return { messageId, eventId: row.event_id, hop: row.hop, correlationId: row.correlation_id };
}

/** The child workflow input: the delegate runs in the child thread with the coordinator's taint. */
function childInputOf(plan: Plan, w: Written, childTaskId: string): TaskWorkflowInput {
  const { input, call, recipientId, senderHandle } = plan;
  const userText = frameAgentMessage({
    ...{ senderAgentId: input.senderAgentId, hop: w.hop, text: delegationText(call) },
    ...(senderHandle === undefined ? {} : { senderHandle }),
    ...{ messageId: w.messageId, kind: 'delegation' },
  });
  return {
    ...{ taskId: childTaskId, userId: input.userId, ownerAgentId: recipientId },
    ...{ threadId: w.messageId, sourceEventId: w.eventId, mode: 'normal', userText },
    ...(input.taint === undefined || input.taint.length === 0 ? {} : { taint: [...input.taint] }),
    ...originField(input.origin),
  };
}

/** Create (idempotently) the child task of the written delegation on the same transaction. */
async function createChild(
  c: pg.PoolClient,
  deps: DelegationDeps,
  plan: Plan,
  w: Written,
  definitionVersion: number,
): Promise<string> {
  const { input, recipientId } = plan;
  const childTaskId = await createDelegatedTask(c, deps, {
    ...{
      row: { id: w.eventId, user_id: input.userId, payload: {} },
      recipientAgentId: recipientId,
    },
    ...{ senderAgentId: input.senderAgentId, parentTaskId: input.taskId },
    ...{ delegationDepth: plan.parent.depth + 1, hop: w.hop, correlationId: w.correlationId },
    ...{ threadId: w.messageId, definitionVersion, taint: input.taint ?? [] },
  });
  if (childTaskId === undefined) throw new ForeignTaskError();
  return childTaskId;
}

/** Write the delegation row (once per request id) and its child task on one transaction. */
async function writeDelegation(
  c: pg.PoolClient,
  deps: DelegationDeps,
  plan: Plan,
  definitionVersion: number,
): Promise<PrepareDelegationResult> {
  const args = writeArgsOf(deps, plan);
  const lineage = delegationLineage(plan, args.ids.messageId);
  const res = await writeReturnMessageTx(c, { args, lineage });
  const w = await readWritten(c, res.messageId);
  const childTaskId = await createChild(c, deps, plan, w, definitionVersion);
  const childInput = childInputOf(plan, w, childTaskId);
  const { recipientId } = plan;
  return {
    status: 'delegated',
    messageId: w.messageId,
    childTaskId,
    recipientAgentId: recipientId,
    childInput,
  };
}

/**
 * Write the delegation row and its event and create (idempotently) the child task in one
 * transaction, so no reader ever sees the delegation event without its child task; never starts
 * the child. A task holding the event's key that is not this parent's child rolls it all back.
 */
async function delegate(deps: DelegationDeps, plan: Plan): Promise<PrepareDelegationResult> {
  const { userId } = plan.input;
  try {
    const version = await pinnableVersionOf(deps, userId, plan.recipientId);
    if (version === undefined) return rejected('unknown recipient agent');
    return await withUserContext(deps.pool, userId, (c) => writeDelegation(c, deps, plan, version));
  } catch (error) {
    if (error instanceof MissingActiveVersionError) return rejected(NO_VERSION);
    if (error instanceof ForeignTaskError) return rejected(NOT_STARTED);
    throw error;
  }
}

/** Every check before the Guard; the plan, or why the delegation is refused. */
async function planOf(
  deps: DelegationDeps,
  input: PrepareDelegationInput,
): Promise<Plan | PrepareDelegationResult> {
  const parsed = delegateToolInputSchema.safeParse(input.input);
  if (!parsed.success) return rejected('invalid delegate_task input');
  const call = parsed.data;
  const parent = await loadParent(deps.pool, input);
  if (parent === undefined) return rejected('unknown task');
  const facts = await roomDelegationFacts(deps, input.userId, input.taskId);
  const target = await checkPlace(deps, input, call, facts);
  if ('status' in target) return target;
  const refused = checkLimits(deps, call, parent);
  if (refused !== undefined) return rejected(refused);
  return { input, call, parent, ...target };
}

/**
 * Build the prepareDelegation activity: validate the model input, refuse an unknown task or
 * recipient, a self-delegation, a recipient outside the sender's delegation targets, a task
 * delegated out of a room, and a delegation over the depth or hop limit. In a room (the task's
 * thread is a room) only the room's current lead may delegate, and only to another current
 * member, whatever its delegation targets (the Guard's room rule, refused here first). Ask the
 * Guard (DELEGATE, only hashes of the text) under the call's stable request id, so a retry after
 * an approval is answered from it; then on ALLOW write the delegation row (kind 'delegation', a new child thread) and create
 * the child task. Retries with the same request id write nothing new and return the same
 * child task and workflow input. The child workflow is started by the coordinator workflow.
 * @param deps - pool, registry, Guard client and id generator.
 */
export function prepareDelegation(
  deps: DelegationDeps,
): (input: PrepareDelegationInput) => Promise<PrepareDelegationResult> {
  return async (input) => {
    const plan = await planOf(deps, input);
    if ('status' in plan) return plan;
    const refused = await askGuard(deps, plan);
    if (refused !== undefined) return refused;
    return delegate(deps, plan);
  };
}
