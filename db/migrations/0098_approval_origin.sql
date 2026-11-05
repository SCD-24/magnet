-- Owning component: policy-engine (approval origin; additive, idempotent).
-- policy.approval keeps the origin of the proposal behind an approval card: a jsonb array of
-- {host, firstSeen, via} objects, one per host, capped by the Guard when it stores the row. The
-- worker supplies it, so it is display data (as history.interaction_turn.origin, 0096): no Guard or
-- policy code reads it, and it is kept out of the action hash. NULL means unknown, not clean:
-- approvals from before this migration, cards the egress proxy raised and runtime hand-offs have no
-- record, while '[]' is a proposal with no origin. The readers keep the column grants of 0015, so
-- platform_api_reader is granted the new column on its own (as for 0085); nothing else is widened.
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS origin jsonb;
GRANT SELECT (origin) ON policy.approval TO platform_api_reader;
