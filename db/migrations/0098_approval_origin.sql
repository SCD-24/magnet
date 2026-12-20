ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS origin jsonb;
GRANT SELECT (origin) ON policy.approval TO platform_api_reader;
