import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { wakeRetryLimits, workItemWakeLimits, workItemWakesEnabled } from './config.js';
import { eventLogAlerts } from './event-log-alerts.js';
import { createAccountErasureSubscriber } from './account-erasure-subscriber.js';
import { createAgentDeletedSubscriber } from './agent-deleted-subscriber.js';
import { createAgentMessageSubscriber } from './agent-message-subscriber.js';
import {
  createAgentReplyReturnSubscriber,
  createTaskCancelledReturnSubscriber,
  createTaskFailedReturnSubscriber,
} from './agent-reply-return.js';
import { createControlSubscriber } from './control-subscriber.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { createKeepAwakeCheckSubscriber } from './keep-awake-check-subscriber.js';
import { createProgramsRestoredSubscriber } from './programs-restored-subscriber.js';
import { createRestoreFellBackSubscriber } from './restore-fell-back-subscriber.js';
import { createRoomReplySubscriber } from './room-reply-subscriber.js';
import { createSubscriber } from './subscriber.js';
import { createQuestionAnsweredSubscriber } from './question-answered-subscriber.js';
import { createTaskCancelSubscriber } from './task-cancel-subscriber.js';
import { createThreadCompactSubscriber } from './thread-compact-subscriber.js';
import { createWakeFiredSubscriber } from './wake-fired-subscriber.js';
import { createWorkItemWakeSubscriber } from './work-item-wake-budget.js';
import type { RuntimeConfig } from './runtime-clients.js';

/** Event-log subscribers the runtime runs: task routing, agent-message delivery, direct-message answer return (replies, failures and cancels), room reply mentions, approved held room wakes, control lock, agent deletion, keep-awake check-ins, wake_when wakes, restart continuations, restart notices, user task cancels, answers to option questions, work-item wakes, thread compaction requests, account erasure requests. */
export const SUBSCRIBERS = [
  createSubscriber,
  createAgentMessageSubscriber,
  createAgentReplyReturnSubscriber,
  createTaskFailedReturnSubscriber,
  createTaskCancelledReturnSubscriber,
  createRoomReplySubscriber,
  createHeldWakeApprovalSubscriber,
  createControlSubscriber,
  createAgentDeletedSubscriber,
  createKeepAwakeCheckSubscriber,
  createWakeFiredSubscriber,
  createProgramsRestoredSubscriber,
  createRestoreFellBackSubscriber,
  createTaskCancelSubscriber,
  createQuestionAnsweredSubscriber,
  createWorkItemWakeSubscriber,
  createThreadCompactSubscriber,
  createAccountErasureSubscriber,
] as const;

/**
 * The subscribers to run: all of SUBSCRIBERS, except the work-item wake subscriber while
 * WORK_ITEM_WAKES_ENABLED is off ('false', '0' or an unrecognised value; unset is on), so an
 * operator can stop agents being woken on work-item transitions.
 * @param config - configuration.
 */
export function runtimeSubscribers(config: RuntimeConfig) {
  return SUBSCRIBERS.filter(
    (create) => create !== createWorkItemWakeSubscriber || workItemWakesEnabled(config),
  );
}

/** The room fan-out cap, retry cap, work-item wake caps and alert recorder the wake subscribers share. */
export function wakeSettings(config: RuntimeConfig, logger: Logger, pool: pg.Pool) {
  return {
    roomMaxWakes: config.ROOM_MAX_WAKES_PER_MESSAGE,
    alerts: eventLogAlerts(pool, logger),
    wakeRetry: wakeRetryLimits(config),
    workItemWakeLimits: workItemWakeLimits(config),
  };
}
