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

export const QUESTION_ANSWERED_CURSOR_NAME = 'question-answered-router';

const LOG_PREFIX = 'question_answered';

const SELECT_ANSWERS = selectEventsSql(EVENT_TYPES.questionAnswered, 'user');

const SELECT_WAITING_TASK = `SELECT workflow_id FROM runtime.task
  WHERE id::text = $1 AND user_id::text = $2 AND owner_agent_id::text = $3
    AND workflow_id IS NOT NULL AND status IN (${UNFINISHED_LIST})`;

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
    if (!(error instanceof WorkflowNotFoundError)) throw error;
    deps.logger.warn({ event: `${LOG_PREFIX}.workflow_gone`, workflowId }, 'workflow ended');
    return false;
  }
}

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

export function createQuestionAnsweredSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: QUESTION_ANSWERED_CURSOR_NAME,
    selectSql: SELECT_ANSWERS,
    types: [EVENT_TYPES.questionAnswered],
    handle: handleQuestionAnswered,
    skipHandledReplays: true,
  });
}
