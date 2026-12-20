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
  VALUES ($1::text, $7::text, NULL, $2::text, $3::jsonb, now(), $4::text, $5::text, $6::text)
  ON CONFLICT ((payload->>'eventId'), (payload->>'subscriber'), user_id,
               (coalesce(agent_id::text, '')))
  WHERE type = 'agent_wake.event_abandoned'
  DO NOTHING`;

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
