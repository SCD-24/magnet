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
/** Longest one summarise call may run: one model call over the thread's older turns. */
const SUMMARISE_MAX_MINUTES = 10;
/** Heartbeat interval budget matching agent-worker's keepAlive pings. */
const HEARTBEAT_TIMEOUT_SECONDS = 30;
/** Pause between two checks while a task of the thread is running. */
export const IDLE_CHECK_INTERVAL_MS = IDLE_CHECK_SECONDS * MS_PER_SECOND;
/** Longest the compaction waits for the thread's running tasks; after it, it summarises anyway. */
export const IDLE_WAIT_CAP_MS = IDLE_WAIT_CAP_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;

/** The agent-worker activity that writes the summary. */
export interface SummariseActivities {
  summariseThread(input: SummariseThreadInput): Promise<SummariseThreadResult>;
}

/** How a compaction ended. */
export interface CompactThreadResult {
  /** compacted: summary and event written; unchanged: the stored summary reaches as far; empty:
   * nothing to summarise; failed: the summary could not be written, the stored one is kept. */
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

/** Wait, on workflow timers, until no task of the thread runs; at most IDLE_WAIT_CAP_MS. */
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

/** The worker's summary, or undefined (logged) when every attempt failed. */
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

/**
 * Summarise a thread's older turns: wait until none of its tasks runs, have the agent's worker
 * write the summary, then store it and append thread.compacted. An empty thread or a failed
 * summary writes nothing, so the stored summary stays. Started as `compact:<threadId>`; the run
 * always ends, so a later request starts a new one.
 * @param input - the thread, its owner and the summarising agent.
 * @returns how it ended.
 */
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
