-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- wake_when v0: a cold boot of a VM no longer fires its pending program wakes on the spot. It marks
-- them instead: restarted_at is when the cold boot ended the waited-on program (epoch seconds), 0
-- while it has not. The wake sweep then fires a marked wake with fired_reason 'vm_restarted' under
-- the same rules as any due wake: deferred while its agent has an unfinished task, dropped when its
-- registering task was stopped. A marked wake no longer holds its VM awake.
ALTER TABLE computer.agent_wake ADD COLUMN IF NOT EXISTS restarted_at bigint NOT NULL DEFAULT 0;
