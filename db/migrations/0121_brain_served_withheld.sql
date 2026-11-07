-- Owning component: memory-engine (schema brain; additive, idempotent).
-- Marks a served row whose lesson was withheld from the agent. Existing rows default to false (served).
-- brain_writer already has table-level SELECT, INSERT, UPDATE, DELETE on brain.served (0115); tenant_isolation still applies.
ALTER TABLE brain.served ADD COLUMN IF NOT EXISTS withheld boolean NOT NULL DEFAULT false;
