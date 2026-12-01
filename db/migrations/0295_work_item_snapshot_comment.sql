-- Owning component: agent-runtime (ADR 0003 follow-up of #1286 review, issue #1267 item 1; metadata
-- only, forward-only). Corrects a sentence in the header of 0294, which is applied and so is not
-- edited: it says `fact_count` "keeps the frame's 'newest N of M' line true". It did not. 0294 puts
-- every runtime fact first and then the newest 20 facts the agents wrote, so "newest N of M" (N all
-- facts shown, M all facts) called the runtime facts "newest" and counted them against the agents'
-- total. The frame (services/agent-runtime/src/work-item-frame.ts) now words the line from the
-- facts it is given: "all R runtime, then the newest N of M written by agents".
-- No behaviour changes: the function body, owner and grants stay as 0294 made them. This file only
-- records, on the function itself, what its `facts` hold and what `fact_count` counts.
SET LOCAL lock_timeout = '5s';

COMMENT ON FUNCTION runtime.work_item_snapshot(public.ulid, public.ulid) IS
  'Prompt view of a work item for one party (NULL for a non-party). facts: every runtime fact '
  '(at most 50, 0292) first, then the newest 20 facts the agents wrote (self, relayed), each group '
  'oldest first. fact_count counts all facts of the item, runtime and agent-written, so the number '
  'the agents wrote is fact_count minus the runtime facts in facts (0294, 0295).';
