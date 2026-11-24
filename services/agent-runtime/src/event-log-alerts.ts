import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { WakeAbandonedPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { EVENT_ABANDONED_ALERT, logAlerts } from './guard-error.js';
import type { AlertRecorder } from './guard-error.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

/**
 * Idempotent: one row per (abandoned event, subscriber, tenant, agent). A restart or cursor replay
 * re-abandons the same event after another round of attempts and must not record (and so show) a
 * second one, and two runtimes racing on it cannot both insert: the partial unique index
 * agent_wake_abandoned_uq (db/migrations/0224) decides. The conflict target below repeats the
 * index key and predicate (the type is a literal there so Postgres can infer the partial index).
 */
const INSERT_ABANDONED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1::text, $7::text, NULL, $2::text, $3::jsonb, now(), $4::text, $5::text, $6::text)
  ON CONFLICT ((payload->>'eventId'), (payload->>'subscriber'), user_id,
               (coalesce(agent_id::text, '')))
  WHERE type = 'agent_wake.event_abandoned'
  DO NOTHING`;

/**
 * Pick the text-free payload fields explicitly; nothing else in `fields` is recorded. `threadId` and
 * `agentId` are included only when the alert carries them (a missing active version), so the event
 * can be placed in its thread.
 */
function abandonedPayload(fields: Record<string, unknown>): WakeAbandonedPayload {
  const threadId = fields['threadId'];
  const agentId = fields['agentId'];
  return {
    subscriber: String(fields['subscriber']),
    code: String(fields['code']),
    eventId: String(fields['eventId']),
    attempts: Number(fields['attempts']),
    ageMs: Number(fields['ageMs']),
    ...(typeof threadId === 'string' ? { threadId } : {}),
    ...(typeof agentId === 'string' ? { agentId } : {}),
  };
}

/** Insert the abandoned event in the tenant's RLS context; a failed insert is logged, never thrown. */
function record(
  ...[pool, logger, userId, payload, id]: [pg.Pool, Logger, string, WakeAbandonedPayload, string]
): void {
  const params = [id, EVENT_TYPES.agentWakeEventAbandoned, JSON.stringify(payload)];
  const rest = [userId, EVENT_SOURCE, EVENT_TRUST, payload.agentId ?? null];
  withUserContext(pool, userId, (c) => c.query(INSERT_ABANDONED, [...params, ...rest])).catch(
    () => {
      logger.error(
        { event: 'agent_wake.alert_record_failed', eventId: payload.eventId, userId },
        'could not record agent_wake.event_abandoned',
      );
    },
  );
}

/**
 * An alert recorder that logs every alert as {@link logAlerts} does and also appends an
 * agent_wake.event_abandoned system event to the Event Log (once per event and agent), in the abandoned event's tenant
 * (the `userId` field of the alert, which is not logged or stored in the payload). Other alerts
 * only log. Recording is fire-and-forget: a failed insert is logged and never thrown.
 * @param pool - database pool; the insert runs in the tenant's RLS context.
 * @param logger - service logger.
 * @param newId - event id generator.
 */
export function eventLogAlerts(
  pool: pg.Pool,
  logger: Logger,
  newId: () => string = ulid,
): AlertRecorder {
  const log = logAlerts(logger);
  return {
    record: (event, fields) => {
      const { userId, ...logged } = fields;
      log.record(event, logged);
      if (event !== EVENT_ABANDONED_ALERT || typeof userId !== 'string') return;
      record(pool, logger, userId, abandonedPayload(logged), newId());
    },
  };
}
