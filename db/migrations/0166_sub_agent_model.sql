-- Owning component: operational-store (per-sub-agent model choice; additive, idempotent).
-- Records the model tier a sub-agent ran on, who picked it, and what the decision cost. Every
-- column is nullable, so rows written before this migration read as null. platform_api_reader
-- already holds table-level SELECT on runtime.sub_agent (0147), which covers new columns, so
-- no column grant is added here. runtime_service's write grant is also table-level (0147).
ALTER TABLE runtime.sub_agent
  ADD COLUMN IF NOT EXISTS model_tier text,
  ADD COLUMN IF NOT EXISTS model_provider text,
  ADD COLUMN IF NOT EXISTS model_id text,
  ADD COLUMN IF NOT EXISTS model_source text,
  ADD COLUMN IF NOT EXISTS complexity_hint text,
  ADD COLUMN IF NOT EXISTS decision_ms integer,
  ADD COLUMN IF NOT EXISTS decision_confidence double precision;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.sub_agent'::regclass
      AND conname = 'sub_agent_model_source_check'
  ) THEN
    ALTER TABLE runtime.sub_agent
      ADD CONSTRAINT sub_agent_model_source_check
      CHECK (model_source IN ('decision', 'rule', 'parent'));
  END IF;
END
$$;
