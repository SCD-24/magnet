-- Owning component: operational-store (adds the policy.pr_approval_changed event type to the
-- policy_guard_insert_types policy on event_log.event; idempotent). The policy is re-created from
-- its newest definition (0113) with every type and predicate kept and only the new type added.
-- Policy Guard appends the event in the transaction that changes the user's pull-request approval
-- choices (0198). scheduler_subscriber_read (0113) already hides every policy.% type, so no other
-- policy changes.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
SET LOCAL lock_timeout = '5s';

-- The Guard role is created by the bootstrap, so the policy exists only where the role does.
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
          'policy.pr_approval_changed'
        )
        AND trust = 'system'
        AND source = 'policy-guard'
      );
  END IF;
END
$$;
