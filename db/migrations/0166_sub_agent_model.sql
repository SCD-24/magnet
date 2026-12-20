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
