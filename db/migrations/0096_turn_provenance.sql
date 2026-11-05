-- Owning component: operational-store (history turn provenance; additive, idempotent).
-- history.interaction_turn keeps the taint labels and the origin of a turn, so a turn read back
-- later can still say what it was based on. taint holds the same labels as the agent.reply event;
-- origin is a jsonb array of {host, firstSeen, via} objects, one per host, capped by the writer.
-- Origin comes from input the untrusted worker supplies, so it is display data: no Guard or policy
-- code reads it. Rows from before this migration read as untainted with no origin. The readers and
-- writers keep their table-level grants (0012, 0051, 0088), which cover new columns.
ALTER TABLE history.interaction_turn
  ADD COLUMN IF NOT EXISTS taint text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS origin jsonb NOT NULL DEFAULT '[]';
