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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_erasure TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
