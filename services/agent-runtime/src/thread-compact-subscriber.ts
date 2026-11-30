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

/** Default cursor name of the thread-compact router. */
export const THREAD_COMPACT_CURSOR_NAME = 'thread-compact-router';

/** Platform API appends the user's request with trust 'user' (0275). */
const SELECT_REQUESTS = selectEventsSql(EVENT_TYPES.threadCompactRequested, 'user');

/**
 * The Temporal client's start as the compaction calls it. RoutingDeps types `start` for task
 * workflows only; the client behind it (runtime.ts) starts any workflow by name.
 */
interface CompactStarter {
  workflow: {
    start(
      name: string,
      options: { taskQueue: string; workflowId: string; args: [CompactThreadInput] },
    ): Promise<unknown>;
  };
}

/** Start the thread's compaction; one already running for the thread makes this a no-op. */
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

/**
 * Start the compaction a user asked for. The thread and agent are checked under the event's user:
 * the thread must be the user's, a named agent the user's and, in a room, a member. A room request
 * naming no agent is summarised by the lead, else the first member. The workflow id is per thread,
 * so a request while one runs is a no-op and one after it ended runs again.
 * @param deps - routing dependencies.
 * @param row - the thread.compact_requested event.
 * @returns true: the event is complete, so a replay of it is skipped (skipHandledReplays).
 */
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

/**
 * Create the thread.compact_requested subscriber: when the user asks to compact a thread, start
 * its compaction workflow.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createThreadCompactSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: THREAD_COMPACT_CURSOR_NAME,
    selectSql: SELECT_REQUESTS,
    types: [EVENT_TYPES.threadCompactRequested],
    handle: (routing, row) => handleThreadCompactRequested(routing, row),
    skipHandledReplays: true,
  });
}
