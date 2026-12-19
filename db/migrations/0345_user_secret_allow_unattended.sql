-- Owning component: operational-store (runtime schema; additive and idempotent).
-- Refs #198. A per-secret owner switch, `allow_unattended` (default false): when true, a task that
-- runs for, or descends from, a routine may run `computer@1:exec` with `with_secret` naming this
-- one secret. Until now the Policy Guard refused every such command (`with_secret_routine`). This
-- migration adds the column, its rules and the Guard's read of it; nothing reads the column until
-- the Guard change that ships with it, and every existing row gets false, so a deploy of this file
-- alone changes no behaviour.
-- 1. runtime.user_secret.allow_unattended boolean NOT NULL DEFAULT false.
-- 2. CHECK user_secret_unattended_not_ask: the column and `ask_each_time` (0324) are never both
--    true. "Ask me each time" needs a person to approve each use and nobody answers in an
--    unattended run, so the two are exclusive in the table, not only in the API.
-- 2b. runtime.secret_window.unattended: true for a window the Guard opened for a command of a
--    routine's run. The Guard closes such a window, and no read counts it, as soon as its secret no
--    longer has `allow_unattended` (or asks each time), so turning the switch off also ends a window
--    that is already open, not only new ones. Existing windows are false (they were never unattended).
-- 3. Who may write it. platform_api_secrets holds table-level INSERT and UPDATE (0086) and sets it
--    on behalf of the signed-in owner only. agent_worker_secrets held table-level INSERT (0086) so
--    it could create the agent's pending request; that grant is replaced by a column-level INSERT
--    on exactly the columns `insertSecretRequest` writes, which leaves this column (and status,
--    ask_each_time and every later column) to its default: an agent can never create a row with
--    the switch on. The worker has no UPDATE.
-- 4. policy_owner (the Policy Guard) may read the column, as it reads ask_each_time (0324).
-- 5. The Guard may append the audit event `policy.secret_unattended_window` (routine id, agent,
--    secret name, host and action hash of each command of a routine's run that got a window).
--    The policy policy_guard_insert_types is re-created from its newest definition (0202) with
--    every type and predicate kept and only the new type added; scheduler_subscriber_read (0113)
--    already hides every policy.% type.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

-- 1. The switch.
ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS allow_unattended boolean NOT NULL DEFAULT false;

-- 2. Exclusive with ask_each_time. ADD CONSTRAINT has no IF NOT EXISTS, so test the catalog.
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

-- 2b. Whether a window was opened for a routine's run. Written by the Guard only.
ALTER TABLE runtime.secret_window
  ADD COLUMN IF NOT EXISTS unattended boolean NOT NULL DEFAULT false;

-- 3. The agent worker may insert only the columns of a pending request.
REVOKE INSERT ON runtime.user_secret FROM agent_worker_secrets;
GRANT INSERT (user_id, name, host, scheme, header, username, reason, requested_by_agent, task_id,
  path_prefixes, agent_ids, unscoped_default, respect_existing_auth, injections)
  ON runtime.user_secret TO agent_worker_secrets;

-- 4. The Guard reads it. Only where the role exists, as 0321 and 0324.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT (allow_unattended) ON runtime.user_secret TO policy_owner;
    GRANT INSERT (unattended) ON runtime.secret_window TO policy_owner;
  END IF;
END
$$;

-- 5. The audit event type. The Guard role is created by the bootstrap, so the policy exists only
-- where the role does.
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
