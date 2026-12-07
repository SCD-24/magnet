-- Owning component: operational-store (schema registry; account erasure request, additive,
-- idempotent). Refs #1430 (E2 slice 1, the infosec design for E1 to E4): a durable, audited, cancellable
-- request row with a 14-day grace period. This slice does NO disable step and NO deletion: the
-- only reader of the row is the account's own GET route, and the worst case is a row nothing acts
-- on. Later slices (disable, the staged erasure job) hang off the same row.
--
-- 1. registry.erasure_request: one row per request. user_id has no foreign key on purpose: a
--    later slice deletes the account, and this row is the record that it was asked for. RLS is
--    forced with tenant_isolation on app.user_id.
-- 2. The grace period comes from the column DEFAULT (clock_timestamp() + 14 days, the database
--    clock) and no role may write it: platform_api_erasure has SELECT, INSERT on (id, user_id,
--    reauth_at) and UPDATE on (state, cancelled_at) only. The CHECK below also keeps a later code
--    path (or a later grant) from shortening it.
-- 3. At most one open (pending or running) request per user: a partial unique index. A cancelled
--    or finished request frees it.
-- 4. platform_api_erasure (new NOLOGIN role, one per feature as for the other Platform API roles)
--    also appends account.erasure_requested and account.erasure_cancelled (trust user, source
--    platform-api) through a RESTRICTIVE insert policy, as 0026 and 0063. Payloads carry the
--    request id and grace_until only, never an email or a path. Both types are platform-internal,
--    so they join scheduler_subscriber_read's NOT IN list (keep it in step with EVENT_TYPES in
--    packages/runtime-contracts/src/index.ts). No SELECT on event_log.event: inserts must not use
--    RETURNING.
-- Platform API reaches the role with SET LOCAL ROLE inside the user's transaction. The grant to
-- the service role is INHERIT FALSE, SET TRUE (as 0027, 0063 and 0246), so nothing inherits the role.
-- Locks: CREATE TABLE on a new table; DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock
-- on event_log.event until this migration commits, bounded by lock_timeout (on a timeout the
-- transaction rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_erasure') THEN
    CREATE ROLE platform_api_erasure NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_erasure', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_erasure TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS registry.erasure_request (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- When the user last authenticated, from the token's auth_time (a fresh step-up, checked by
  -- Platform API before the insert).
  reauth_at timestamptz NOT NULL,
  grace_until timestamptz NOT NULL DEFAULT clock_timestamp() + interval '14 days',
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'cancelled', 'running', 'done')),
  stage text,
  cursor text,
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  cancelled_at timestamptz,
  CONSTRAINT erasure_request_grace_min
    CHECK (grace_until >= requested_at + interval '14 days'),
  CONSTRAINT erasure_request_cancelled_at
    CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS erasure_request_one_open_idx
  ON registry.erasure_request (user_id) WHERE state IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS erasure_request_user_idx
  ON registry.erasure_request (user_id, requested_at DESC);

ALTER TABLE registry.erasure_request OWNER TO registry_owner;
ALTER TABLE registry.erasure_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.erasure_request FORCE ROW LEVEL SECURITY;
REVOKE ALL ON registry.erasure_request FROM PUBLIC;
DROP POLICY IF EXISTS tenant_isolation ON registry.erasure_request;
CREATE POLICY tenant_isolation ON registry.erasure_request
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA registry TO platform_api_erasure;
GRANT SELECT ON registry.erasure_request TO platform_api_erasure;
-- INSERT is by column: the role cannot name requested_at, grace_until, state or the job fields.
GRANT INSERT (id, user_id, reauth_at) ON registry.erasure_request TO platform_api_erasure;
GRANT UPDATE (state, cancelled_at) ON registry.erasure_request TO platform_api_erasure;

GRANT USAGE ON SCHEMA event_log TO platform_api_erasure;
GRANT INSERT ON event_log.event TO platform_api_erasure;
DROP POLICY IF EXISTS platform_api_erasure_insert_types ON event_log.event;
CREATE POLICY platform_api_erasure_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_erasure
  WITH CHECK (
    type IN ('account.erasure_requested', 'account.erasure_cancelled')
    AND trust = 'user' AND source = 'platform-api'
  );

DROP POLICY IF EXISTS scheduler_subscriber_read ON event_log.event;
CREATE POLICY scheduler_subscriber_read ON event_log.event
  FOR SELECT TO scheduler_service
  USING (
    type = 'trigger.fired'
    OR (
      type NOT LIKE 'policy.%'
      AND type NOT IN (
        'message.received',
        'task.created',
        'task.completed',
        'task.failed',
        'task.cancelled',
        'task.cancel_requested',
        'step.model_call',
        'agent.reply',
        'approval.requested',
        'approval.decided',
        'trigger.fired',
        'routine.run.skipped',
        'agent.message',
        'agent.message.dropped',
        'room.wake_capped',
        'room.mention_ignored',
        'room.no_target',
        'room.pause_resumed',
        'room.lead_changed',
        'agent_wake.event_abandoned',
        'tool.outcome',
        'tool.started',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected',
        'account.erasure_requested',
        'account.erasure_cancelled',
        'question.asked',
        'question.answered',
        'question.expired',
        'work_item.transitioned',
        'thread.compact_requested',
        'thread.compacted',
        'room.paused',
        'room.wake_held'
      )
    )
  );

-- Dev service role may SET ROLE to the NOLOGIN role, only where it exists, and does not inherit
-- it (as 0027, 0063 and 0246): it has no access to the table outside the SET LOCAL ROLE
-- transaction.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_erasure TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
