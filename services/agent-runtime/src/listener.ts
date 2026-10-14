import type { Logger } from '@magnet/service-kit';
import { createBackoff } from './backoff.js';

/** First reconnect delay, ms. */
export const RECONNECT_BASE_MS = 500;
/** Reconnect delay cap, ms. */
export const RECONNECT_MAX_MS = 30_000;

/** Dedicated LISTEN connection surface (satisfied by pg.Client). */
export interface ListenClient {
  query(sql: string): Promise<unknown>;
  on(event: string, listener: () => void): unknown;
  end(): Promise<void>;
}

/** Dependencies of the listener. */
export interface ListenerDeps {
  factory: () => Promise<ListenClient>;
  /** Called on every notification and after each (re)connect. */
  onWake: () => Promise<void>;
  logger: Logger;
}

/** Listener controls. */
export interface Listener {
  start(): Promise<void>;
  stop(): Promise<void>;
}

function attach(next: ListenClient, onWake: () => Promise<void>, reconnect: () => void): void {
  let lost = false;
  const onLost = (): void => {
    if (!lost) reconnect();
    lost = true;
  };
  next.on('notification', () => void onWake());
  next.on('error', onLost);
  next.on('end', onLost);
}

/**
 * LISTEN on the event_log channel with capped exponential reconnect backoff.
 * @param deps - client factory, wake callback and logger.
 * @returns start/stop controls.
 */
export function createListener(deps: ListenerDeps): Listener {
  let client: ListenClient | undefined;
  const backoff = createBackoff({ baseMs: RECONNECT_BASE_MS, maxMs: RECONNECT_MAX_MS }, () => {
    void connect();
  });
  const connect = async (): Promise<void> => {
    try {
      const next = await deps.factory();
      attach(next, deps.onWake, backoff.schedule);
      await next.query('LISTEN event_log');
      client = next;
      backoff.reset();
      await deps.onWake();
    } catch (error) {
      deps.logger.error({ event: 'listen.failed', err: String(error) }, 'listen failed');
      backoff.schedule();
    }
  };
  return { start: connect, stop: () => stopListening(backoff.cancel, client) };
}

async function stopListening(cancel: () => void, client: ListenClient | undefined): Promise<void> {
  cancel();
  await client?.end().catch(() => undefined);
}
