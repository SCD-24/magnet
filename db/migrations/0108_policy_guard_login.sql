DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_policy_guard') THEN
    GRANT policy_owner TO magnet_policy_guard;
    GRANT INSERT ON event_log.event TO magnet_policy_guard;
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
          'policy.agent_skip_all_changed'
        )
        AND trust = 'system'
        AND source = 'policy-guard'
      );
  END IF;
END
$$;
