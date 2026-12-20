SET LOCAL lock_timeout = '5s';

COMMENT ON FUNCTION runtime.work_item_snapshot(public.ulid, public.ulid) IS
  'Prompt view of a work item for one party (NULL for a non-party). facts: every runtime fact '
  '(at most 50, 0292) first, then the newest 20 facts the agents wrote (self, relayed), each group '
  'oldest first. fact_count counts all facts of the item, runtime and agent-written, so the number '
  'the agents wrote is fact_count minus the runtime facts in facts (0294, 0295).';
