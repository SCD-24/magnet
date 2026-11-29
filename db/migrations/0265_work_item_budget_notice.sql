-- Owning component: operational-store (one more branch on runtime_insert_types and two partial
-- indexes; additive, idempotent). ADR 0003 WP4b, budget slice.
-- Item wakes have their own budget (12 per item, 6 per recipient, a rolling window). agent-runtime
-- counts the wake tasks, and the first wake it drops in a window writes one fixed-text notice to
-- the item's owner as an agent.reply (via 'work_item_notice', no task). Three changes:
-- 1. runtime_insert_types (newest definition: 0241): the runtime_service role may also insert an
--    agent.reply, and only the budget notice: trust 'system', source 'agent-runtime' and payload
--    via 'work_item_notice'. Every other branch is copied unchanged. An agent.reply of any other
--    via, or with any other trust or source, is still refused, so the runtime cannot write a
--    reply that looks like a task's answer.
-- 2. task_work_item_owner_idx on runtime.task (owner_agent_id, id) WHERE work_item_id IS NOT NULL:
--    the per-recipient wake count reads one agent's item tasks inside the window (task ids are
--    ULIDs, so the window is an id range). The per-item count uses task_work_item_idx (0260).
-- 3. work_item_notice_key_idx on event_log.event (user_id, noticeKey, id) WHERE the row is a budget
--    notice: "was this notice written in the window" is one index probe.
-- Locks: CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a transaction) takes
-- a SHARE lock on its table until this migration commits, so writes to runtime.task and
-- event_log.event wait for the build; reads continue. The predicates match few or no rows (no
-- budget notice exists before this change, and only tasks of work items have work_item_id), but a
-- build still scans the table once. DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on
-- event_log.event until this migration commits; lock_timeout bounds only the wait for the lock (on
-- a timeout the transaction rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS task_work_item_owner_idx
  ON runtime.task (owner_agent_id, id) WHERE work_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS work_item_notice_key_idx
  ON event_log.event (user_id, ((payload->'notice')->>'noticeKey'), id)
  WHERE type = 'agent.reply' AND payload->>'via' = 'work_item_notice';

DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND type NOT IN ('task.feedback', 'task.cancel_requested')
     AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
    OR (type IN ('room.wake_capped', 'room.mention_ignored', 'room.no_target',
                 'agent_wake.event_abandoned')
        AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'step.model_call' AND trust = 'untrusted')
    OR (type = 'question.expired' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'agent.reply' AND trust = 'system' AND source = 'agent-runtime'
        AND payload->>'via' = 'work_item_notice')
  );
