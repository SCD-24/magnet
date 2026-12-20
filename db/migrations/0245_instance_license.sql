CREATE TABLE IF NOT EXISTS runtime.instance (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
  first_started_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.instance OWNER TO runtime_owner;

INSERT INTO runtime.instance (singleton) VALUES (true) ON CONFLICT DO NOTHING;

GRANT USAGE ON SCHEMA runtime TO platform_api_reader;
GRANT SELECT ON runtime.instance TO platform_api_reader;
