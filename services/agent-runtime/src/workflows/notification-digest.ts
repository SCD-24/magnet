import {
  condition,
  continueAsNew,
  defineSignal,
  log,
  patched,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE, MAX_NOTIFY_ITEMS } from '@magnet/runtime-contracts';
import { DIGEST_SIGNAL, isDigestRef } from '../delivery-types.js';
import type { DeliveryActivities, DigestRef, NotificationRoute } from '../delivery-types.js';
import { quietDelayMs } from './quiet-hours.js';

export const DIGEST_QUIET_ACTIVITY_PATCH = 'digest-quiet-activity-v1';

const MAX_SIGNALS = 100;
const MAX_BUFFER = 500;
const MS_PER_SEC = 1000;
const ACTIVITY_MAX_ATTEMPTS = 5;

const acts = proxyActivities<DeliveryActivities>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: ACTIVITY_MAX_ATTEMPTS },
});

const digestSignal = defineSignal<[unknown]>(DIGEST_SIGNAL);

export interface DigestInput {
  userId: string;
  agentId: string;
  pending?: DigestRef[];
  firstAt?: number;
}

async function flush(input: DigestInput, route: NotificationRoute, refs: DigestRef[]) {
  const { userId, agentId } = input;
  const { destination } = route;
  if (destination === undefined) {
    log.warn('digest.dropped', { reason: 'no_destination', userId, agentId, count: refs.length });
    return;
  }
  const items = await acts.resolveDigestItems({ userId, agentId, items: refs });
  for (let i = 0; i < items.length; i += MAX_NOTIFY_ITEMS) {
    try {
      await acts.deliverNotify({
        ...{ userId, agentId, destination },
        items: items.slice(i, i + MAX_NOTIFY_ITEMS),
      });
    } catch (error) {
      log.error('digest.failed', { userId, agentId, err: String(error) });
    }
  }
}

async function holdUntilDue(
  firstAt: number,
  route: NotificationRoute,
  full: () => boolean,
): Promise<boolean> {
  const windowWait = firstAt + route.batchWindowSecs * MS_PER_SEC - Date.now();
  if (windowWait > 0 && (await condition(full, windowWait))) return true;
  const nowMs = Date.now();
  const quietWait = patched(DIGEST_QUIET_ACTIVITY_PATCH)
    ? await acts.computeQuietDelay({ nowMs, window: route })
    : quietDelayMs(nowMs, route);
  if (quietWait > 0 && (await condition(full, quietWait))) return true;
  return full();
}

function acceptRefs(buffer: DigestRef[], items: unknown): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (buffer.length >= MAX_BUFFER) return;
    if (isDigestRef(item)) buffer.push(item);
  }
}

export async function notificationDigestWorkflow(input: DigestInput): Promise<void> {
  const { userId, agentId } = input;
  const state = { buffer: [...(input.pending ?? [])], signals: 0 };
  setHandler(digestSignal, (items) => {
    state.signals += 1;
    acceptRefs(state.buffer, items);
  });
  let firstAt = input.firstAt;
  do {
    await condition(() => state.buffer.length > 0);
    firstAt ??= Date.now();
    const route = await acts.getNotificationRoute({ userId, agentId });
    if (await holdUntilDue(firstAt, route, () => state.signals >= MAX_SIGNALS)) {
      return continueAsNew<typeof notificationDigestWorkflow>({
        ...{ userId, agentId, firstAt },
        pending: state.buffer,
      });
    }
    await flush(input, route, state.buffer.splice(0));
    firstAt = undefined;
  } while (state.buffer.length > 0);
}
