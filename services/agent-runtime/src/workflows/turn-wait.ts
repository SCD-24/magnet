import { log, patched, proxyActivities, sleep } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type { ThreadTurnActivities } from '../thread-turn.js';

const RUNTIME_MAX_ATTEMPTS = 5;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const TURN_CHECK_SECONDS = 5;
const TURN_WAIT_CAP_MINUTES = 15;
export const TURN_CHECK_INTERVAL_MS = TURN_CHECK_SECONDS * MS_PER_SECOND;
export const TURN_WAIT_CAP_MS = TURN_WAIT_CAP_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;
export const TURN_WAIT_PATCH = 'thread-turn-wait-v1';
export const TURN_WAIT_SKIP_PATCH = 'thread-turn-skip-v1';

const turn = proxyActivities<ThreadTurnActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

export async function waitForTurn(ids: {
  userId: string;
  taskId: string;
  skip?: boolean;
}): Promise<void> {
  if (!patched(TURN_WAIT_PATCH)) return;
  if (ids.skip === true && patched(TURN_WAIT_SKIP_PATCH)) return;
  const target = { userId: ids.userId, taskId: ids.taskId };
  let waitedMs = 0;
  while (await turn.mustWaitForTurn(target)) {
    if (waitedMs >= TURN_WAIT_CAP_MS) {
      log.warn('turn_wait.cap_reached', { taskId: ids.taskId, waitedMs });
      return;
    }
    await sleep(TURN_CHECK_INTERVAL_MS);
    waitedMs += TURN_CHECK_INTERVAL_MS;
  }
}
