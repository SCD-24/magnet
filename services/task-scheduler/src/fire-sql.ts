import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { SCHEDULER_SOURCE } from './triggers.js';

export const LOCK = 'SELECT pg_advisory_xact_lock(hashtext($1))';

export const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, '${SCHEDULER_SOURCE}', 'system')`;

export const FIND_FIRED = `SELECT 1 FROM event_log.event
  WHERE user_id = $1 AND type = 'trigger.fired'
    AND payload->>'triggerId' = $2 AND payload->>'matchedEventId' = $3`;

export const FIND_SKIPPED = `SELECT 1 FROM event_log.event
  WHERE user_id = $1 AND type = '${EVENT_TYPES.routineRunSkipped}'
    AND payload->>'routineId' = $2 AND payload->>'matchedEventId' = $3`;
