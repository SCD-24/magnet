import type { Logger } from '@magnet/service-kit';
import { createBackoff } from './backoff.js';

/** First reconnect delay, ms. */
export const RECONNECT_BASE_MS = 500;
/** Reconnect delay cap, ms. */
export const RECONNECT_MAX_MS = 30_000;
/** Interval of the safety wake that runs without a notification, ms: a missed NOTIFY cannot strand an event longer. */
export const SAFETY_WAKE_MS = 60_000;

/** A notification as pg delivers it; only the payload is read. */
export interface ListenNotification {
  payload?: string | undefined;
}

/** Dedicated LISTEN connection surface (satisfied by pg.Client). */
export interface ListenClient {
  query(sql: string): Promise<unknown>;
  on(event: string, listener: (message?: ListenNotification) => void): unknown;
  end(): Promise<void>;
}

/** Dependencies of the listener. */
export interface ListenerDeps {
  factory: () => Promise<ListenClient>;
  /**
   * Called on every notification that names one of `types` or names no type, after each
   * (re)connect, and every SAFETY_WAKE_MS.
   */
  onWake: () => Promise<void>;
  logger: Logger;
  /** Event types the woken drain reads; unset wakes on every notification. */
  types?: readonly string[];
}

/** Listener controls. */
export interface Listener {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * The event type an event_log notification names.
 * @param payload - the NOTIFY payload (JSON with id, user_id and, since 0145, type).
 * @returns the type, or undefined when the payload names none or is unreadable.
 */
export function notifiedType(payload: string | undefined): string | undefined {
  try {
    const body: unknown = JSON.parse(payload ?? '');
    if (typeof body !== 'object' || body === null) return undefined;
    const type = (body as { type?: unknown }).type;
    return typeof type === 'string' ? type : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a notification wakes: no type filter, an untyped notification, or a listed type. */
function wakes(types: ReadonlySet<string> | undefined, message?: ListenNotification): boolean {
  if (types === undefined) return true;
  const type = notifiedType(message?.payload);
  return type === undefined || types.has(type);
}

/** The notification handler: wakes unless the notification names a type outside `deps.types`. */
function notifyHandler(deps: ListenerDeps): (message?: ListenNotification) => void {
  const types = deps.types === undefined ? undefined : new Set(deps.types);
  return (message) => {
    if (wakes(types, message)) void deps.onWake();
  };
}

function attach(
  next: ListenClient,
  onWake: (message?: ListenNotification) => void,
  reconnect: () => void,
): void {
  let lost = false;
  const onLost = (): void => {
    if (!lost) reconnect();
    lost = true;
  };
  next.on('notification', onWake);
  next.on('error', onLost);
  next.on('end', onLost);
}

/** A repeating safety wake; unref'd so it never keeps the process alive. */
function createSafetyWake(onWake: () => Promise<void>): { start(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    start() {
      timer ??= setInterval(() => void onWake(), SAFETY_WAKE_MS);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}

/**
 * LISTEN on the event_log channel with capped exponential reconnect backoff, plus a safety wake
 * every SAFETY_WAKE_MS.
 * @param deps - client factory, wake callback, logger and the optional type filter.
 * @returns start/stop controls.
 */
export function createListener(deps: ListenerDeps): Listener {
  let client: ListenClient | undefined;
  const onNotify = notifyHandler(deps);
  const safety = createSafetyWake(deps.onWake);
  const backoff = createBackoff({ baseMs: RECONNECT_BASE_MS, maxMs: RECONNECT_MAX_MS }, () => {
    void connect();
  });
  const connect = async (): Promise<void> => {
    try {
      const next = await deps.factory();
      attach(next, onNotify, backoff.schedule);
      await next.query('LISTEN event_log');
      client = next;
      backoff.reset();
      await deps.onWake();
    } catch (error) {
      deps.logger.error({ event: 'listen.failed', err: String(error) }, 'listen failed');
      backoff.schedule();
    }
  };
  const start = (): Promise<void> => (safety.start(), connect());
  return { start, stop: () => (safety.stop(), stopListening(backoff.cancel, client)) };
}

async function stopListening(cancel: () => void, client: ListenClient | undefined): Promise<void> {
  cancel();
  await client?.end().catch(() => undefined);
}
