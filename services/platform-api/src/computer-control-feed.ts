import { withUserContext } from '@magnet/db';
import { COMPUTER_CONTROL_CHANGED_EVENT } from '@magnet/runtime-contracts';
import type { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { INPUT_CHANNEL } from './computer-view-store.js';

/** Type of the event the Computer Runtime appends with every input-lock change. */
export const CONTROL_CHANGED_EVENT = COMPUTER_CONTROL_CHANGED_EVENT;

/** Postgres NOTIFY channel of every appended event (the one `/v1/stream` listens on). */
const EVENT_CHANNEL = 'event_log';
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;
const BACKOFF_FACTOR = 2;
const noop = (): void => undefined;
/**
 * The type of one event, with its payload only for a control change. The NOTIFY carries only the
 * id and user id (db/migrations/0013), so the type is read here, without the agent message join.
 */
const CONTROL_EVENT_SQL = `SELECT type, CASE WHEN type = $2 THEN payload END AS payload
  FROM event_log.event WHERE id = $1`;

/** What a subscriber is told: the lock the change reports, when the event said so. */
export interface ControlSignal {
  /** The lock state after the change (`agent`, `user`, `requested`, `handoff_pending`). */
  to?: string | undefined;
}

/** Pushes input-lock and input-holder changes of a desktop to the streams that watch it. */
export interface ControlFeed {
  /**
   * Call `onSignal` whenever the lock or the input holder of this desktop may have changed
   * (also after a lost listener reconnects, since signals may have been missed meanwhile).
   * @returns the function that unsubscribes.
   */
  subscribe(userId: string, agentId: string, onSignal: (s: ControlSignal) => void): () => void;
  close(): Promise<void>;
}

/** Dependencies of {@link createPgControlFeed}. */
export interface PgControlFeedDeps {
  /** Pool the changed event is read from, under the user's row-level security. */
  pool: pg.Pool;
  logger: ReturnType<typeof createLogger>;
  /** Builds the dedicated LISTEN client; defaults to one from `databaseUrl`. */
  listenClientFactory?: (() => pg.Client) | undefined;
  databaseUrl?: string | undefined;
}

type Handler = (s: ControlSignal) => void;

/** One event as the feed reads it: the payload is null unless it is a control change. */
interface EventTypeRow {
  type: string;
  payload: unknown;
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
}

function parse(raw: string | undefined): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(raw ?? ''));
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

class PgControlFeed implements ControlFeed {
  /** user id → agent id → handlers. */
  private readonly subs = new Map<string, Map<string, Set<Handler>>>();
  private listener: pg.Client | undefined;
  private retry: NodeJS.Timeout | undefined;
  private attempt = 0;
  private closed = false;
  /** Set while the LISTEN connection is down: signals may be missed until it is back. */
  private outage = false;

  constructor(private readonly deps: PgControlFeedDeps) {
    this.connect();
  }

  subscribe(userId: string, agentId: string, onSignal: Handler): () => void {
    const agents = this.subs.get(userId) ?? new Map<string, Set<Handler>>();
    const handlers = agents.get(agentId) ?? new Set<Handler>();
    handlers.add(onSignal);
    agents.set(agentId, handlers);
    this.subs.set(userId, agents);
    return () => {
      handlers.delete(onSignal);
      if (handlers.size === 0 && agents.get(agentId) === handlers) agents.delete(agentId);
      if (agents.size === 0 && this.subs.get(userId) === agents) this.subs.delete(userId);
    };
  }

  private fire(userId: string, agentId: string | undefined, signal: ControlSignal): void {
    const agents = this.subs.get(userId);
    if (agents === undefined) return;
    for (const [id, handlers] of agents) {
      if (agentId !== undefined && id !== agentId) continue;
      for (const h of [...handlers]) h(signal);
    }
  }

  private fireAll(): void {
    for (const userId of [...this.subs.keys()]) this.fire(userId, undefined, {});
  }

  private connect(): void {
    const { listenClientFactory, databaseUrl } = this.deps;
    const url = databaseUrl;
    const factory =
      listenClientFactory ??
      (url === undefined ? undefined : () => new pg.Client({ connectionString: url }));
    if (factory === undefined || this.closed) return;
    const client = factory();
    client.on('error', () => this.reconnect(client));
    client.on('end', () => this.reconnect(client));
    client.on('notification', (m) => void this.onNotify(m.channel, m.payload));
    this.listen(client).catch(() => this.reconnect(client));
  }

  private async listen(client: pg.Client): Promise<void> {
    await client.connect();
    if (!this.closed) {
      await client.query(`LISTEN ${EVENT_CHANNEL}`);
      await client.query(`LISTEN ${INPUT_CHANNEL}`);
    }
    if (this.closed) {
      client.removeAllListeners();
      client.on('error', noop);
      await client.end().catch(noop);
      return;
    }
    this.attempt = 0;
    this.listener = client;
    if (this.outage) {
      this.outage = false;
      this.fireAll();
    }
  }

  private reconnect(client: pg.Client): void {
    if (this.listener === client) this.listener = undefined;
    if (!this.closed) this.outage = true;
    client.removeAllListeners();
    client.on('error', noop);
    void client.end().catch(noop);
    if (this.closed || this.retry !== undefined) return;
    const delay = Math.min(RECONNECT_BASE_MS * BACKOFF_FACTOR ** this.attempt, RECONNECT_MAX_MS);
    this.attempt += 1;
    this.deps.logger.warn({ event: 'computer_control_feed.reconnect', delay }, 'listener lost');
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.connect();
    }, delay);
  }

  private async onNotify(channel: string, raw: string | undefined): Promise<void> {
    const note = parse(raw);
    const userId = str(note['user_id']);
    if (userId === undefined || !this.subs.has(userId)) return;
    if (channel === INPUT_CHANNEL) return this.fire(userId, str(note['agent_id']), {});
    if (channel !== EVENT_CHANNEL) return;
    const id = str(note['id']);
    if (id === undefined) return;
    try {
      const event = await this.readEvent(userId, id);
      if (event === undefined) return this.fire(userId, undefined, {});
      if (event.type !== CONTROL_CHANGED_EVENT) return;
      const payload = asRecord(event.payload);
      this.fire(userId, str(payload['agent_id']), { to: str(payload['to']) });
    } catch (err) {
      this.deps.logger.warn(
        { event: 'computer_control_feed.fetch_failed', err: String(err) },
        'control event unreadable; refreshing viewers',
      );
      this.fire(userId, undefined, {});
    }
  }

  /** The event's type (and a control change's payload) under the user's RLS; undefined if hidden. */
  private async readEvent(userId: string, id: string): Promise<EventTypeRow | undefined> {
    const params = [id, CONTROL_CHANGED_EVENT];
    const res = await withUserContext(this.deps.pool, userId, (c) =>
      c.query<EventTypeRow>(CONTROL_EVENT_SQL, params),
    );
    return res.rows[0];
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retry !== undefined) clearTimeout(this.retry);
    const listener = this.listener;
    this.listener = undefined;
    this.subs.clear();
    if (listener) {
      listener.removeAllListeners();
      listener.on('error', noop);
      await listener.end().catch(noop);
    }
  }
}

/**
 * Subscribe to the Postgres NOTIFY feeds that report an input-lock change
 * (`computer.control_changed` events on `event_log`) or an input-holder change (`computer_input`),
 * and fan each out to the streams of that user's desktop. Returns undefined when no database
 * URL or listener factory is given (streams then rely on their safety re-check alone).
 * @param deps - pool, logger and listener source.
 */
export function createPgControlFeed(deps: PgControlFeedDeps): ControlFeed | undefined {
  if (deps.listenClientFactory === undefined && deps.databaseUrl === undefined) return undefined;
  return new PgControlFeed(deps);
}
