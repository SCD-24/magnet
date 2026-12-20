import type { Logger } from '@magnet/service-kit';
import { createBackoff } from './backoff.js';

export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 30_000;
export const SAFETY_WAKE_MS = 60_000;

export interface ListenNotification {
  payload?: string | undefined;
}

export interface ListenClient {
  query(sql: string): Promise<unknown>;
  on(event: string, listener: (message?: ListenNotification) => void): unknown;
  end(): Promise<void>;
}

export interface ListenerDeps {
  factory: () => Promise<ListenClient>;
  onWake: () => Promise<void>;
  logger: Logger;
  types?: readonly string[];
}

export interface Listener {
  start(): Promise<void>;
  stop(): Promise<void>;
}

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

function wakes(types: ReadonlySet<string> | undefined, message?: ListenNotification): boolean {
  if (types === undefined) return true;
  const type = notifiedType(message?.payload);
  return type === undefined || types.has(type);
}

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
