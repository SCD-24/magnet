-- Owning component: operational-store (adds the tool.outcome event type to four event_log.event
-- policies; idempotent). Each policy is re-created from its newest definition with every
-- predicate kept and only 'tool.outcome' added to the type list.
-- 1. policy_guard_insert_types (0108): Policy Guard appends tool.outcome.
-- 2. computer_service_insert_types (0077): Computer Runtime appends tool.outcome.
-- 3. agent_worker_insert_types (0012): Agent Worker appends tool.outcome.
-- 4. scheduler_subscriber_read (0110): tool.outcome is platform-internal, so it joins the NOT IN
--    list (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).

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
          'tool.outcome'
        )
        AND trust = 'system'
        AND source = 'policy-guard'
      );
  END IF;
END
$$;

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

DROP POLICY IF EXISTS agent_worker_insert_types ON event_log.event;
CREATE POLICY agent_worker_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO agent_worker_writer
  WITH CHECK (type IN ('step.model_call', 'agent.reply', 'tool.outcome') AND trust = 'untrusted');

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
        'agent_wake.event_abandoned',
        'tool.outcome'
      )
    )
  );
