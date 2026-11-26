import { withUserContext } from '@magnet/db';
import {
  EVENT_TYPES,
  QUESTION_ANSWERED_SIGNAL,
  questionAnsweredPayloadSchema,
} from '@magnet/runtime-contracts';
import type { QuestionAnsweredSignal } from '@magnet/runtime-contracts';
import { WorkflowNotFoundError } from '@temporalio/client';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { UNFINISHED_LIST } from './thread-turn.js';

/** Default cursor name of the question-answered router. */
export const QUESTION_ANSWERED_CURSOR_NAME = 'question-answered-router';

const LOG_PREFIX = 'question_answered';

/** Platform API appends the user's answer with trust 'user' (0235); nothing else is read. */
const SELECT_ANSWERS = selectEventsSql(EVENT_TYPES.questionAnswered, 'user');

/**
 * The workflow of the task that waits on the question: the event's user's own unfinished task,
 * owned by the agent that asked. 'running' is included: the task may not have recorded its wait
 * yet when the answer lands (the workflow keeps an early signal).
 */
const SELECT_WAITING_TASK = `SELECT workflow_id FROM runtime.task
  WHERE id::text = $1 AND user_id::text = $2 AND owner_agent_id::text = $3
    AND workflow_id IS NOT NULL AND status IN (${UNFINISHED_LIST})`;

/** Send the signal; false when there is nobody to signal (no signaler, or the workflow ended). */
async function signalWorkflow(
  deps: RoutingDeps,
  workflowId: string,
  signal: QuestionAnsweredSignal,
): Promise<boolean> {
  const handle = deps.temporal.workflow.getHandle?.(workflowId);
  if (handle === undefined) {
    deps.logger.warn({ event: `${LOG_PREFIX}.no_signaler`, workflowId }, 'cannot signal');
    return false;
  }
  try {
    await handle.signal(QUESTION_ANSWERED_SIGNAL, signal);
    return true;
  } catch (error) {
    // A workflow that already ended has nothing to resume; any other failure retries the batch.
    if (!(error instanceof WorkflowNotFoundError)) throw error;
    deps.logger.warn({ event: `${LOG_PREFIX}.workflow_gone`, workflowId }, 'workflow ended');
    return false;
  }
}

/**
 * Tell the waiting task's workflow which options the user chose. An answer with no task, for a
 * task that is not the user's or not unfinished, or for a workflow that is gone, signals nothing.
 * A signal that fails is thrown, so the batch is retried on the next drain (the workflow keeps the
 * first answer per question, so a repeat is harmless).
 * @param deps - routing dependencies.
 * @param row - the question.answered event.
 * @returns true when the event is complete, so a replay of it is skipped (skipHandledReplays).
 */
export async function handleQuestionAnswered(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  const parsed = questionAnsweredPayloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: `${LOG_PREFIX}.invalid`, eventId: row.id }, 'skipping invalid event');
    return true;
  }
  const { id, agentId, taskId, optionIds } = parsed.data;
  if (taskId === undefined) return true;
  const found = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<{ workflow_id: string }>(SELECT_WAITING_TASK, [taskId, row.user_id, agentId]),
  );
  const workflowId = found.rows[0]?.workflow_id;
  if (workflowId === undefined) return true;
  const signal: QuestionAnsweredSignal = { questionId: id, optionIds };
  if (await signalWorkflow(deps, workflowId, signal)) {
    deps.logger.info({ event: `${LOG_PREFIX}.signalled`, eventId: row.id, taskId }, 'signalled');
  }
  return true;
}

/**
 * Create the question.answered subscriber: when the user answers an agent's question, signal the
 * workflow of the task that waits for it so the step resumes with the answer.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createQuestionAnsweredSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: QUESTION_ANSWERED_CURSOR_NAME,
    selectSql: SELECT_ANSWERS,
    types: [EVENT_TYPES.questionAnswered],
    handle: handleQuestionAnswered,
    skipHandledReplays: true,
  });
}
