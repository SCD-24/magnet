import { DEFAULT_WORK_ITEM_WAKE_LIMITS } from '@magnet/runtime-contracts';
import type { WorkItemWakeLimits } from '@magnet/runtime-contracts';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { checkWorkItemWakeBudget } from './work-item-budget.js';
import { writeWorkItemNotice } from './work-item-notice.js';
import type { WorkItemNoticeDeps } from './work-item-notice.js';
import { createWorkItemSubscriber } from './work-item-subscriber.js';
import type { WorkItemWakeBudget } from './work-item-subscriber.js';

export function createWorkItemWakeBudget(deps: WorkItemNoticeDeps): WorkItemWakeBudget {
  return async (c, request) => {
    const now = deps.now?.() ?? Date.now();
    const { userId, itemId, recipientAgentId, sourceEventId, snapshot } = request;
    const decision = await checkWorkItemWakeBudget(
      c,
      { userId, itemId, recipientAgentId, sourceEventId },
      deps.limits,
      now,
    );
    if (decision.allowed) return 'allowed';
    await writeWorkItemNotice(
      c,
      {
        ...{ userId, itemId, recipientAgentId, scope: decision.scope, counts: decision.counts },
        ownerAgentId: snapshot.owner_agent_id,
        originRoomId: snapshot.origin_room_id ?? null,
      },
      deps,
    );
    return 'dropped';
  };
}

export function createWorkItemWakeSubscriber(deps: SubscriberDeps): Subscriber {
  const limits: WorkItemWakeLimits = deps.workItemWakeLimits ?? DEFAULT_WORK_ITEM_WAKE_LIMITS;
  const noticeDeps: WorkItemNoticeDeps = {
    limits,
    ...(deps.newId === undefined ? {} : { newId: deps.newId }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  return createWorkItemSubscriber({ ...deps, budget: createWorkItemWakeBudget(noticeDeps) });
}
