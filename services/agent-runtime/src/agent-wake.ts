import { ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { originField } from '@magnet/runtime-contracts';
import type {
  AgentMessageDroppedPayload,
  AttachmentRef,
  OriginEntry,
} from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { logCapped, recordDropped } from './agent-message-dropped.js';
import { frameAgentMessage } from './agent-message-frame.js';
import { guardArguments, propose } from './agent-message-guard.js';
import type { GuardClient } from './agent-message-guard.js';
import { attachmentsInput } from './attachment-chain.js';
import { guardErrorCode, isTransientGuardError, noteGuardFailure } from './guard-error.js';
import type { AlertRecorder } from './guard-error.js';
import { createTaskFromSeed, insertDelegatedTask } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';

/**
 * The ONE place an agent wakes another agent.
 *
 * Every agent-to-agent wake (a `send_agent_message` delivery and a room `@mention`) goes through
 * this module in two steps: {@link guardAgentWake} asks the Policy Guard for a MESSAGE proposal
 * that carries the sender's taint, and only on ALLOW does {@link wakeAgent} create the recipient
 * task, which starts with the same taint so it keeps it for its whole run. Nothing else in
 * agent-runtime may create an agent-requested task: agent-wake.test.ts scans the sources for it.
 */

/** Why a wake did not run; these are the `reason` of the agent.message.dropped event. */
export type WakeHoldReason = 'taint_held' | 'guard_denied';

/** The Guard proposal for one wake. */
export interface WakeProposal {
  /** Stable per wake and recipient, so a retry is answered from the recorded decision. */
  requestId: string;
  userId: string;
  senderAgentId: string;
  /** The sender's task (the Guard resolves the principal from it). */
  senderTaskId: string;
  definitionVersion: string;
  recipientId: string;
  /** The sender turn's taint labels; empty for an untainted turn. */
  taint: readonly string[];
  /** The message; only its hash leaves the runtime. */
  text: string;
  inReplyTo?: string | null;
  priority?: string;
}

/** What the Guard decided about a wake. */
export type WakeVerdict =
  | { allowed: true }
  | { allowed: false; reason: WakeHoldReason; outcome: ActionOutcome | undefined };

const DEFAULT_PRIORITY = 'normal';

const GUARD_DENIED: WakeVerdict = { allowed: false, reason: 'guard_denied', outcome: undefined };

/**
 * The reason a non-ALLOW outcome is recorded under: an ASK that names an approval is a hold
 * (`taint_held`), because approving that card can resume the wake, whether the card came from the
 * turn's taint or from a rule. It does not key on taint: when the Guard lifts the taint hold
 * (ALLOW) no outcome reaches here, and an ASK with no approval has nothing to resume, so it is
 * `guard_denied`.
 */
export function holdReasonOf(out: ActionOutcome): WakeHoldReason {
  return out.outcome === Outcome.ASK && out.approvalId !== '' ? 'taint_held' : 'guard_denied';
}

/**
 * Ask the Policy Guard whether the sender's turn may wake the recipient (MESSAGE proposal to
 * `agent:<recipientId>` with the turn's taint). Throws when the Guard call fails; the error is
 * tagged as a Guard failure, and an Unauthenticated one raises agent_wake.guard_unauthenticated.
 * @param guard - Policy Guard client.
 * @param p - the proposal.
 * @param alerts - where an Unauthenticated failure is alerted; no alert when undefined.
 * @returns allowed, or the hold reason and the Guard's outcome.
 */
export async function guardAgentWake(
  guard: GuardClient,
  p: WakeProposal,
  alerts?: AlertRecorder,
): Promise<WakeVerdict> {
  const args = guardArguments(
    p.recipientId,
    { text: p.text, in_reply_to: p.inReplyTo ?? null },
    p.priority ?? DEFAULT_PRIORITY,
  );
  const who = { userId: p.userId, taskId: p.senderTaskId, senderAgentId: p.senderAgentId };
  const proposal = { ...who, definitionVersion: p.definitionVersion, requestId: p.requestId };
  const out = await propose(
    guard,
    { ...proposal, input: {}, taint: [...p.taint] },
    p.recipientId,
    args,
  ).catch((error: unknown) => {
    noteGuardFailure(error, alerts, { requestId: p.requestId, recipientAgentId: p.recipientId });
    throw error;
  });
  if (out.outcome === Outcome.ALLOW) return { allowed: true };
  return { allowed: false, reason: holdReasonOf(out), outcome: out };
}

/**
 * The verdict for a wake that has no workflow to answer an approval. Without a configured Guard
 * it fails closed: only an untainted wake goes ahead. A transient Guard failure (unreachable,
 * overloaded: see {@link isTransientGuardError}) is not a decision: the error is thrown, so the
 * caller's drain backs off and retries the source event, never recording a hold for it. A
 * permanent failure would be retried forever and stall the caller's cursor, which every tenant
 * shares: it is logged and answered as guard_denied, so the wake is recorded as held and the
 * cursor moves on.
 * @param guard - Policy Guard client; undefined when the deployment has none.
 * @param p - the proposal.
 * @param logger - where a permanent Guard failure is logged.
 * @param alerts - where an Unauthenticated failure is alerted; no alert when undefined.
 */
export async function guardAgentWakeClosed(
  guard: GuardClient | undefined,
  p: WakeProposal,
  logger: Logger,
  alerts?: AlertRecorder,
): Promise<WakeVerdict> {
  if (guard === undefined) {
    return p.taint.length === 0 ? { allowed: true } : GUARD_DENIED;
  }
  try {
    return await guardAgentWake(guard, p, alerts);
  } catch (error) {
    if (isTransientGuardError(error)) throw error;
    // The error's own message, never the wake text (only its hash ever reaches the Guard).
    const err = ConnectError.from(error).rawMessage;
    const what = { event: 'agent_wake.guard_permanent_error', code: guardErrorCode(error), err };
    logger.error({ ...what, requestId: p.requestId, recipientAgentId: p.recipientId }, 'guard');
    return GUARD_DENIED;
  }
}

const SELECT_WOKEN =
  'SELECT 1 FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

/**
 * Whether this wake already created the recipient task. A task is only ever created after a
 * Guard ALLOW, so a replayed source event (each drain re-reads a lookback window) need not ask
 * the Guard again; {@link wakeAgent} still finds the task and (idempotently) starts its workflow.
 * @param deps - routing dependencies.
 * @param row - the source event row.
 * @param recipientAgentId - the woken agent.
 */
export async function alreadyWoken(
  deps: RoutingDeps,
  row: EventRow,
  recipientAgentId: string,
): Promise<boolean> {
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const res = await c.query(SELECT_WOKEN, [row.id, recipientAgentId]);
    return res.rows.length > 0;
  });
}

/** The agent wake a Guard ALLOW clears. */
export interface AgentWake {
  /**
   * `message`: a send_agent_message delivery; `mention`: a room reply @mention; `work_item`: a
   * work-item transition (ADR 0003), whose `text` is already framed by frameWorkItem.
   */
  via: 'message' | 'mention' | 'work_item';
  /** The source event row; (row.id, recipientAgentId) is the idempotency key of the task. */
  row: EventRow;
  senderAgentId: string;
  /** The sender's task: the woken task continues its run. */
  senderTaskId: string;
  recipientAgentId: string;
  hop: number;
  /** Null for a work-item wake: it starts a fresh chain (ADR 0003, finding 2). */
  correlationId: string | null;
  threadId: string;
  /** The untrusted message or reply text; framed for the recipient, never stored on the task. */
  text: string;
  /** The sender's handle (without @), framed for the recipient; the id is shown when unset. */
  senderHandle?: string;
  /** The message id, framed for the recipient; a room mention has none. */
  messageId?: string;
  /** `message` or `reply`, framed for the recipient; ignored for a room mention (framed as a handoff). */
  kind?: 'message' | 'reply';
  /** The sender turn's taint; the woken task starts with it and keeps it. */
  taint: readonly string[];
  /** Where the sender's turn read its content; display only, the woken task carries it on. */
  origin?: readonly OriginEntry[];
  /** The chain's source message references (read from that event, never from the text). */
  attachments?: readonly AttachmentRef[];
  /** Per-conversation wake cap and the dropped event recorded when it is reached; none for a work item. */
  wakeCap?: { limit: number; dropped: AgentMessageDroppedPayload };
  /** The item a work-item wake is for and its revision then; stored on the task. */
  workItem?: { id: string; rev: number };
  /** No task when the thread is archived by the time of the insert (see TaskSeed.skipIfArchived). */
  skipIfArchived?: boolean;
  /** Gate run on the task insert's transaction; false creates no task (see TaskSeed.admit). */
  admit?: (c: pg.PoolClient) => Promise<boolean>;
}

/** The sender's handle, owner-scoped; undefined on a miss or a failed lookup (the id is framed). */
export async function senderHandleOf(
  deps: RoutingDeps,
  row: EventRow,
  senderAgentId: string,
): Promise<string | undefined> {
  try {
    return (await deps.agents.getAgent({ userId: row.user_id, agentId: senderAgentId }))?.handle;
  } catch {
    return undefined;
  }
}

/** The recipient's user text: the wake's message framed as untrusted data. */
function framedUserText(w: AgentWake): string {
  if (w.via === 'work_item') return w.text;
  return frameAgentMessage({
    senderAgentId: w.senderAgentId,
    hop: w.hop,
    text: w.text,
    senderHandle: w.senderHandle,
    messageId: w.messageId,
    kind: w.via === 'mention' ? 'handoff' : w.kind,
  });
}

const WAKE_KIND = { message: 'a message', mention: 'a mention', work_item: 'a work item change' };

/**
 * Wake the recipient: create (idempotently) its task and start its workflow. The task carries
 * the sender turn's taint on its workflow input; its row stores that taint united with the
 * sender task's stored inherited_taint. Call only after the Guard cleared the wake.
 * @param deps - routing dependencies.
 * @param w - the wake.
 */
export async function wakeAgent(deps: RoutingDeps, w: AgentWake): Promise<void> {
  const { senderAgentId, hop } = w;
  const what = WAKE_KIND[w.via];
  return createTaskFromSeed(deps, {
    row: w.row,
    agentId: w.recipientAgentId,
    // Never the text: task rows are readable by roles that must not see it.
    goal: `Respond to ${what} from agent ${senderAgentId}`,
    requestedBy: `agent:${senderAgentId}`,
    hop,
    correlationId: w.correlationId,
    ...(w.wakeCap === undefined ? {} : { wakeCap: w.wakeCap }),
    ...(w.workItem === undefined ? {} : { workItem: w.workItem }),
    ...(w.admit === undefined ? {} : { admit: w.admit }),
    ...(w.skipIfArchived === true ? { skipIfArchived: true } : {}),
    run: { parentTaskId: w.senderTaskId },
    input: {
      threadId: w.threadId,
      mode: 'normal',
      userText: framedUserText(w),
      ...(w.taint.length === 0 ? {} : { taint: [...w.taint] }),
      ...originField(w.origin),
      ...attachmentsInput(w.attachments),
    },
  });
}

/** A delegation a Guard DELEGATE ALLOW cleared, whose child task is to be created. */
export interface DelegatedTask {
  /** The delegation's agent.message event row; (row.id, recipientAgentId) is the idempotency key. */
  row: EventRow;
  senderAgentId: string;
  recipientAgentId: string;
  parentTaskId: string;
  /** The parent task's delegation_depth + 1. */
  delegationDepth: number;
  hop: number;
  correlationId: string;
  /** The child task's thread: the delegation message id. */
  threadId: string;
  /** The delegate's active definition version (see pinnableVersionOf); null when unset. */
  definitionVersion: number | null;
  /** The delegating turn's taint; the child also inherits the parent task's stored taint. */
  taint?: readonly string[];
}

/**
 * Create (idempotently) a delegated child task on the caller's transaction, the one that wrote
 * the delegation row and its event, so no reader ever sees that event without the child task:
 * its parent link, depth and requester, with a generic goal (never the task text). Never starts
 * its workflow: the coordinator workflow starts it as a Temporal child. Call only after the
 * Guard allowed the DELEGATE proposal.
 * @param c - a client inside the caller's user-scoped transaction.
 * @param deps - id generator.
 * @param d - the delegation.
 * @returns the child task id (the same one on a repeat); undefined when a task that is not this
 *   parent's child already holds the delegation event's key.
 */
export async function createDelegatedTask(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  d: DelegatedTask,
): Promise<string | undefined> {
  const { senderAgentId } = d;
  const created = await insertDelegatedTask(c, deps, {
    ...{ row: d.row, agentId: d.recipientAgentId, parentTaskId: d.parentTaskId },
    // Never the text: task rows are readable by roles that must not see it.
    goal: `Complete a task delegated by agent ${senderAgentId}`,
    requestedBy: `agent:${senderAgentId}`,
    ...{ hop: d.hop, correlationId: d.correlationId, delegationDepth: d.delegationDepth },
    ...{ definitionVersion: d.definitionVersion, input: { threadId: d.threadId, taint: d.taint } },
  });
  return created?.taskId;
}

/**
 * Record (never retry) that a wake did not run: an agent.message.dropped event the web app shows
 * as a system row, plus a structured warning. The reply that carried the mention stays posted.
 * @param deps - routing dependencies.
 * @param dropped - the dropped payload (reason taint_held or guard_denied).
 */
export async function recordWakeHeld(
  deps: RoutingDeps,
  dropped: AgentMessageDroppedPayload,
): Promise<void> {
  const inserted = await withUserContext(deps.pool, dropped.userId, (c) =>
    recordDropped(c, deps.newId, dropped),
  );
  if (inserted) logCapped(deps.logger, dropped);
}
