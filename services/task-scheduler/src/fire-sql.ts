import { SCHEDULER_SOURCE } from './triggers.js';

/** Transaction-scoped advisory lock keyed by the hash of a string. */
export const LOCK = 'SELECT pg_advisory_xact_lock(hashtext($1))';

/** Appends a scheduler-sourced, system-trust event. */
export const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, '${SCHEDULER_SOURCE}', 'system')`;
