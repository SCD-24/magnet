ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS destination_gate boolean NOT NULL DEFAULT false;
GRANT SELECT (destination_gate) ON policy.approval TO platform_api_reader;
