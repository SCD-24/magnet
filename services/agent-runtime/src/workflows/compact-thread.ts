import { log, proxyActivities, sleep } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE, AGENT_WORKER_QUEUE } from '@magnet/runtime-contracts';
import type { SummariseThreadInput, SummariseThreadResult } from '@magnet/runtime-contracts';
import type { CompactThreadInput, ThreadCompactActivities } from '../thread-compact-record.js';
import { WORKER_SCHEDULE_TO_START_SECONDS } from './failure-reason.js';

const RUNTIME_MAX_ATTEMPTS = 5;
const SUMMARISE_MAX_ATTEMPTS = 3;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const IDLE_CHECK_SECONDS = 5;
const IDLE_WAIT_CAP_MINUTES = 15;
const SUMMARISE_MAX_MINUTES = 10;
const HEARTBEAT_TIMEOUT_SECONDS = 30;
export const IDLE_CHECK_INTERVAL_MS = IDLE_CHECK_SECONDS * MS_PER_SECOND;
export const IDLE_WAIT_CAP_MS = IDLE_WAIT_CAP_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;

export interface SummariseActivities {
  summariseThread(input: SummariseThreadInput): Promise<SummariseThreadResult>;
}

export interface CompactThreadResult {
  status: 'compacted' | 'unchanged' | 'empty' | 'failed';
}

const runtime = proxyActivities<ThreadCompactActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: RUNTIME_MAX_ATTEMPTS },
});

const worker = proxyActivities<SummariseActivities>({
  taskQueue: AGENT_WORKER_QUEUE,
  scheduleToStartTimeout: WORKER_SCHEDULE_TO_START_SECONDS * MS_PER_SECOND,
  startToCloseTimeout: SUMMARISE_MAX_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND,
  heartbeatTimeout: HEARTBEAT_TIMEOUT_SECONDS * MS_PER_SECOND,
  retry: { maximumAttempts: SUMMARISE_MAX_ATTEMPTS },
});

async function waitForIdleThread(input: CompactThreadInput): Promise<void> {
  const ids = { userId: input.userId, threadId: input.threadId };
  let waitedMs = 0;
  while (await runtime.threadHasRunningTask(ids)) {
    if (waitedMs >= IDLE_WAIT_CAP_MS) {
      log.warn('thread_compact.wait_cap_reached', { threadId: input.threadId, waitedMs });
      return;
    }
    await sleep(IDLE_CHECK_INTERVAL_MS);
    waitedMs += IDLE_CHECK_INTERVAL_MS;
  }
}

async function summarise(input: CompactThreadInput): Promise<SummariseThreadResult | undefined> {
  const { userId, agentId, threadId } = input;
  try {
    return await worker.summariseThread({ userId, agentId, threadId });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn('thread_compact.summarise_failed', { threadId, error });
    return undefined;
  }
}

export async function compactThread(input: CompactThreadInput): Promise<CompactThreadResult> {
  await waitForIdleThread(input);
  const result = await summarise(input);
  if (result === undefined) return { status: 'failed' };
  const { summaryUntil } = result;
  if (summaryUntil === null || result.summary.trim() === '') return { status: 'empty' };
  const { recorded } = await runtime.recordThreadSummary({ ...input, ...result, summaryUntil });
  log.info('thread_compact.done', { threadId: input.threadId, recorded });
  return { status: recorded ? 'compacted' : 'unchanged' };
}
