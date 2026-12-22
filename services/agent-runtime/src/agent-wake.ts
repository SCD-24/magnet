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

export type WakeHoldReason = 'taint_held' | 'guard_denied';

export interface WakeProposal {
  requestId: string;
  userId: string;
  senderAgentId: string;
  senderTaskId: string;
  definitionVersion: string;
  recipientId: string;
  taint: readonly string[];
  text: string;
  inReplyTo?: string | null;
  priority?: string;
}

export type WakeVerdict =
  | { allowed: true }
  | { allowed: false; reason: WakeHoldReason; outcome: ActionOutcome | undefined };

const DEFAULT_PRIORITY = 'normal';

const GUARD_DENIED: WakeVerdict = { allowed: false, reason: 'guard_denied', outcome: undefined };

export function holdReasonOf(out: ActionOutcome): WakeHoldReason {
  return out.outcome === Outcome.ASK && out.approvalId !== '' ? 'taint_held' : 'guard_denied';
}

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
    const err = ConnectError.from(error).rawMessage;
    const what = { event: 'agent_wake.guard_permanent_error', code: guardErrorCode(error), err };
    logger.error({ ...what, requestId: p.requestId, recipientAgentId: p.recipientId }, 'guard');
    return GUARD_DENIED;
  }
}

const SELECT_WOKEN =
  'SELECT 1 FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2';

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

export interface AgentWake {
  via: 'message' | 'mention' | 'work_item';
  row: EventRow;
  senderAgentId: string;
  senderTaskId: string;
  recipientAgentId: string;
  hop: number;
  correlationId: string | null;
  threadId: string;
  text: string;
  senderHandle?: string;
  messageId?: string;
  kind?: 'message' | 'reply';
  taint: readonly string[];
  origin?: readonly OriginEntry[];
  attachments?: readonly AttachmentRef[];
  wakeCap?: { limit: number; dropped: AgentMessageDroppedPayload };
  workItem?: { id: string; rev: number };
  skipIfArchived?: boolean;
  omitUserTurn?: boolean;
  admit?: (c: pg.PoolClient) => Promise<boolean>;
}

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

function wakeInput(w: AgentWake): Parameters<typeof createTaskFromSeed>[1]['input'] {
  const omit = w.via === 'mention' || w.omitUserTurn === true;
  return {
    ...{ threadId: w.threadId, mode: 'normal', userText: framedUserText(w) },
    ...(omit ? { omitUserTurn: true } : {}),
    ...(w.taint.length === 0 ? {} : { taint: [...w.taint] }),
    ...originField(w.origin),
    ...attachmentsInput(w.attachments),
  };
}

export async function wakeAgent(deps: RoutingDeps, w: AgentWake): Promise<void> {
  const { senderAgentId, hop } = w;
  return createTaskFromSeed(deps, {
    row: w.row,
    agentId: w.recipientAgentId,
    goal: `Respond to ${WAKE_KIND[w.via]} from agent ${senderAgentId}`,
    requestedBy: `agent:${senderAgentId}`,
    hop,
    correlationId: w.correlationId,
    ...(w.wakeCap === undefined ? {} : { wakeCap: w.wakeCap }),
    ...(w.workItem === undefined ? {} : { workItem: w.workItem }),
    ...(w.admit === undefined ? {} : { admit: w.admit }),
    ...(w.skipIfArchived === true ? { skipIfArchived: true } : {}),
    run: { parentTaskId: w.senderTaskId },
    input: wakeInput(w),
  });
}

export interface DelegatedTask {
  row: EventRow;
  senderAgentId: string;
  recipientAgentId: string;
  parentTaskId: string;
  delegationDepth: number;
  hop: number;
  correlationId: string;
  threadId: string;
  definitionVersion: number | null;
  taint?: readonly string[];
}

export async function createDelegatedTask(
  c: pg.PoolClient,
  deps: Pick<RoutingDeps, 'newId'>,
  d: DelegatedTask,
): Promise<string | undefined> {
  const { senderAgentId } = d;
  const created = await insertDelegatedTask(c, deps, {
    ...{ row: d.row, agentId: d.recipientAgentId, parentTaskId: d.parentTaskId },
    goal: `Complete a task delegated by agent ${senderAgentId}`,
    requestedBy: `agent:${senderAgentId}`,
    ...{ hop: d.hop, correlationId: d.correlationId, delegationDepth: d.delegationDepth },
    ...{ definitionVersion: d.definitionVersion, input: { threadId: d.threadId, taint: d.taint } },
  });
  return created?.taskId;
}

export async function recordWakeHeld(
  deps: RoutingDeps,
  dropped: AgentMessageDroppedPayload,
): Promise<void> {
  const inserted = await withUserContext(deps.pool, dropped.userId, (c) =>
    recordDropped(c, deps.newId, dropped),
  );
  if (inserted) logCapped(deps.logger, dropped);
}
