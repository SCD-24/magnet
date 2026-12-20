import { withUserContext } from '@magnet/db';
import { AGENT_RUNTIME_QUEUE, EVENT_TYPES } from '@magnet/runtime-contracts';
import { threadCompactRequestedPayloadSchema } from '@magnet/runtime-contracts';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { COMPACT_WORKFLOW_NAME, compactWorkflowId } from './thread-compact-record.js';
import type { CompactThreadInput } from './thread-compact-record.js';
import { compactTarget } from './thread-compact-target.js';

export const THREAD_COMPACT_CURSOR_NAME = 'thread-compact-router';

const SELECT_REQUESTS = selectEventsSql(EVENT_TYPES.threadCompactRequested, 'user');

interface CompactStarter {
  workflow: {
    start(
      name: string,
      options: { taskQueue: string; workflowId: string; args: [CompactThreadInput] },
    ): Promise<unknown>;
  };
}

async function startCompaction(deps: RoutingDeps, input: CompactThreadInput): Promise<void> {
  const workflowId = compactWorkflowId(input.threadId);
  const temporal = deps.temporal as unknown as CompactStarter;
  try {
    await temporal.workflow.start(COMPACT_WORKFLOW_NAME, {
      taskQueue: AGENT_RUNTIME_QUEUE,
      workflowId,
      args: [input],
    });
    deps.logger.info({ event: 'thread_compact.started', threadId: input.threadId }, 'started');
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    deps.logger.info({ event: 'thread_compact.duplicate', threadId: input.threadId }, 'running');
  }
}

export async function handleThreadCompactRequested(
  deps: RoutingDeps,
  row: EventRow,
): Promise<boolean> {
  const parsed = threadCompactRequestedPayloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn(
      { event: 'thread_compact.invalid', eventId: row.id },
      'skipping invalid event',
    );
    return true;
  }
  const { threadId, agentId } = parsed.data;
  const ids = { userId: row.user_id, threadId, agentId };
  const target = await withUserContext(deps.pool, row.user_id, (c) => compactTarget(c, ids));
  if (target === null) {
    deps.logger.warn({ event: 'thread_compact.refused', eventId: row.id, threadId }, 'refused');
    return true;
  }
  await startCompaction(deps, { userId: row.user_id, threadId, ...target });
  return true;
}

export function createThreadCompactSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: THREAD_COMPACT_CURSOR_NAME,
    selectSql: SELECT_REQUESTS,
    types: [EVENT_TYPES.threadCompactRequested],
    handle: (routing, row) => handleThreadCompactRequested(routing, row),
    skipHandledReplays: true,
  });
}
