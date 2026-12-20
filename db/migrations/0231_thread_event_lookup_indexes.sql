SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS event_user_thread_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE (payload->>'threadId') IS NOT NULL
    AND (type IN ('message.received', 'agent.reply', 'agent.message',
           'agent.message.dropped', 'brain.lesson_served', 'agent_wake.event_abandoned')
         OR type LIKE 'task.%');
CREATE INDEX IF NOT EXISTS event_user_thread_task_created_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE type = 'task.created';
CREATE INDEX IF NOT EXISTS event_user_task_created_idx
  ON event_log.event (user_id, task_id, id)
  WHERE type = 'task.created';
CREATE INDEX IF NOT EXISTS event_user_sender_thread_idx
  ON event_log.event (user_id, (payload->>'senderThreadId'), id)
  WHERE type = 'agent.message';
CREATE INDEX IF NOT EXISTS event_user_room_idx
  ON event_log.event (user_id, (payload->>'roomId'), id)
  WHERE type LIKE 'room.%';
CREATE INDEX IF NOT EXISTS event_user_room_snake_idx
  ON event_log.event (user_id, (payload->>'room_id'), id)
  WHERE type LIKE 'room.%';
CREATE INDEX IF NOT EXISTS event_user_judge_block_idx
  ON event_log.event (user_id, task_id, id)
  WHERE type = 'policy.decision' AND (payload->>'outcome') = 'block'
    AND (payload->>'stage') = 'judge';
