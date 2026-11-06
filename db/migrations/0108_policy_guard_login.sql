-- Owning component: policy-engine (policy-guard least-privilege role; additive, idempotent).
-- Policy Guard connects as its own role, magnet_policy_guard (created by the bootstrap as a
-- plain role that can connect), instead of the migrator. It inherits policy_owner only: the policy schema it owns
-- and the column grants already made to policy_owner (0010, 0034, 0048, 0060, 0068, 0085, 0095,
-- 0097). It is not a member of event_log_owner or any other owner role, so it cannot UPDATE,
-- DELETE or ALTER event_log.event; the append-only trigger and forced row-level security stay.
--
-- The one write it made outside its schema through the migrator's event_log_owner membership is
-- the event append (services/policy-guard/src/store/decisions.rs append_event). INSERT is granted
-- to the role itself, not to policy_owner: the migrator holds policy_owner with INHERIT
-- (createrole_self_grant), so a RESTRICTIVE policy on policy_owner would bind the migrator too,
-- and an unrestricted INSERT on policy_owner would reach any future member. Granting to the role
-- keeps the grant and its restriction on the same role. tenant_isolation (PUBLIC, permissive)
-- still admits only the session's app.user_id; the RESTRICTIVE policy narrows type/source/trust.
-- The listed types are every type the guard passes to insert_event / insert_user_event.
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
