import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { SCHEDULER_SOURCE } from './triggers.js';

/** Transaction-scoped advisory lock keyed by the hash of a string. */
export const LOCK = 'SELECT pg_advisory_xact_lock(hashtext($1))';

/** Appends a scheduler-sourced, system-trust event. */
export const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, '${SCHEDULER_SOURCE}', 'system')`;

/** The trigger.fired of one (trigger, matched event): an event fire's idempotency key. */
export const FIND_FIRED = `SELECT 1 FROM event_log.event
  WHERE user_id = $1 AND type = 'trigger.fired'
    AND payload->>'triggerId' = $2 AND payload->>'matchedEventId' = $3`;

/** The routine.run.skipped of one (routine, matched event): an overlap-skipped event's key. */
export const FIND_SKIPPED = `SELECT 1 FROM event_log.event
  WHERE user_id = $1 AND type = '${EVENT_TYPES.routineRunSkipped}'
    AND payload->>'routineId' = $2 AND payload->>'matchedEventId' = $3`;
