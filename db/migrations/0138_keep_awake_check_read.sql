DROP POLICY IF EXISTS runtime_subscriber_read ON event_log.event;
CREATE POLICY runtime_subscriber_read ON event_log.event
  FOR SELECT TO runtime_service
  USING (
    type IN (
      'message.received',
      'agent.message',
      'agent.reply',
      'task.failed',
      'approval.decided',
      'room.pause_resumed',
      'computer.control_changed',
      'agent.deleted',
      'computer.keep_awake_check_due'
    )
  );
