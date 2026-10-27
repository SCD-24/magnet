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

const INSERT_ABANDONED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, $6)`;

/** Pick the five text-free payload fields explicitly; nothing else in `fields` is recorded. */
function abandonedPayload(fields: Record<string, unknown>): WakeAbandonedPayload {
  return {
    subscriber: String(fields['subscriber']),
    code: String(fields['code']),
    eventId: String(fields['eventId']),
    attempts: Number(fields['attempts']),
    ageMs: Number(fields['ageMs']),
  };
}

/**
 * An alert recorder that logs every alert as {@link logAlerts} does and also appends an
 * agent_wake.event_abandoned system event to the Event Log, in the abandoned event's tenant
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
      const payload = abandonedPayload(logged);
      const params = [newId(), EVENT_TYPES.agentWakeEventAbandoned, JSON.stringify(payload)];
      withUserContext(pool, userId, (c) =>
        c.query(INSERT_ABANDONED, [...params, userId, EVENT_SOURCE, EVENT_TRUST]),
      ).catch(() => {
        logger.error(
          { event: 'agent_wake.alert_record_failed', eventId: payload.eventId, userId },
          'could not record agent_wake.event_abandoned',
        );
      });
    },
  };
}
