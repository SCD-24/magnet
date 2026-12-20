SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS allow_unattended boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_secret_unattended_not_ask'
      AND conrelid = 'runtime.user_secret'::regclass
  ) THEN
    ALTER TABLE runtime.user_secret
      ADD CONSTRAINT user_secret_unattended_not_ask
      CHECK (NOT (allow_unattended AND ask_each_time));
  END IF;
END
$$;

ALTER TABLE runtime.secret_window
  ADD COLUMN IF NOT EXISTS unattended boolean NOT NULL DEFAULT false;

REVOKE INSERT ON runtime.user_secret FROM agent_worker_secrets;
GRANT INSERT (user_id, name, host, scheme, header, username, reason, requested_by_agent, task_id,
  path_prefixes, agent_ids, unscoped_default, respect_existing_auth, injections)
  ON runtime.user_secret TO agent_worker_secrets;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT (allow_unattended) ON runtime.user_secret TO policy_owner;
    GRANT INSERT (unattended) ON runtime.secret_window TO policy_owner;
  END IF;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_policy_guard') THEN
    DROP POLICY IF EXISTS policy_guard_insert_types ON event_log.event;
    CREATE POLICY policy_guard_insert_types ON event_log.event
      AS RESTRICTIVE FOR INSERT TO magnet_policy_guard
      WITH CHECK (
        type IN (
          'policy.decision',
          'policy.dispatch_failed',
          'approval.requested',
          'approval.decided',
          'policy.run_granted',
          'policy.destination_refused',
          'policy.destination_allow_added',
          'policy.destination_allow_removed',
          'policy.destination_bundle_added',
          'policy.destination_bundle_edited',
          'policy.destination_bundle_removed',
          'policy.destination_bundle_allowed',
          'policy.skip_all_changed',
          'policy.agent_override_changed',
          'policy.agent_skip_all_changed',
          'tool.outcome',
          'policy.pr_approval_changed',
          'policy.secret_unattended_window'
        )
        AND trust = 'system'
        AND source = 'policy-guard'
      );
  END IF;
END
$$;
