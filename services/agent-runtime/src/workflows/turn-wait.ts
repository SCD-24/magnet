import { log, patched, proxyActivities, sleep } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type { ThreadTurnActivities } from '../thread-turn.js';

const RUNTIME_MAX_ATTEMPTS = 5;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const TURN_CHECK_SECONDS = 5;
const TURN_WAIT_CAP_MINUTES = 15;
/** Pause between two turn checks while an earlier task of the thread is unfinished. */
export const TURN_CHECK_INTERVAL_MS = TURN_CHECK_SECONDS * MS_PER_SECOND;
/** Longest a task waits for its turn; after it the task runs anyway. */
export const TURN_WAIT_CAP_MS = TURN_WAIT_CAP_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;
/** Gate: workflows started before the turn wait existed replay without it. */
export const TURN_WAIT_PATCH = 'thread-turn-wait-v1';

// Same options as the task workflow's `runtime` activities.
const turn = proxyActivities<ThreadTurnActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

/**
 * Wait until no earlier unfinished user task of the same agent is open in the thread, asking
 * every TURN_CHECK_INTERVAL_MS. Each ask sends a task_alive ping marked `queued` while the task
 * must wait (see mustWaitForTurn), so the chat shows the message as queued, not working. Writes no
 * status, so the task stays queued; after TURN_WAIT_CAP_MS it logs and proceeds.
 * @param ids - the task and its owner user.
 */
export async function waitForTurn(ids: { userId: string; taskId: string }): Promise<void> {
  if (!patched(TURN_WAIT_PATCH)) return;
  let waitedMs = 0;
  while (await turn.mustWaitForTurn(ids)) {
    if (waitedMs >= TURN_WAIT_CAP_MS) {
      log.warn('turn_wait.cap_reached', { taskId: ids.taskId, waitedMs });
      return;
    }
    await sleep(TURN_CHECK_INTERVAL_MS);
    waitedMs += TURN_CHECK_INTERVAL_MS;
  }
}
