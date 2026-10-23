-- Owning component: policy-engine (reads schema computer); additive, idempotent.
-- The guard supersedes an expired ALLOW only when nothing ran under it. A released execution row
-- means the Computer Runtime gave the decision back without running it, so the guard must see
-- whether an execution was released, not only whether a row exists. Row-level security still
-- limits it to the current app.user_id.
GRANT SELECT (status) ON computer.action_execution TO policy_owner;
