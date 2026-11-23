import { ulid } from 'ulid';
import { createEventSubscriber } from './subscriber.js';
import type { EventSubscriberSpec, Subscriber, SubscriberDeps } from './subscriber.js';

const SEED_CURSOR = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
  VALUES ($1, $2, now()) ON CONFLICT (name) DO NOTHING`;

/**
 * Create an event subscriber whose brand-new cursor starts at "now": events from before it
 * existed are not replayed. An existing cursor is left as it is.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @param spec - cursor name, event query and per-event handler.
 * @returns start/stop/drain controls.
 */
export function createEventSubscriberFromNow(
  deps: SubscriberDeps,
  spec: EventSubscriberSpec,
): Subscriber {
  const inner = createEventSubscriber(deps, spec);
  let seeded: Promise<unknown> | undefined;
  const seed = (): Promise<unknown> => {
    seeded ??= deps.pool.query(SEED_CURSOR, [deps.cursorName ?? spec.cursorName, ulid()]);
    return seeded;
  };
  return {
    start: async () => {
      await seed();
      await inner.start();
    },
    stop: () => inner.stop(),
    drain: async () => {
      await seed();
      await inner.drain();
    },
  };
}
