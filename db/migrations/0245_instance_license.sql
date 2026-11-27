-- Owning component: operational-store (server instance identity; additive, idempotent).
-- One row for the whole server (#977, phase 1 slice B): a random instance id and the time of the
-- first start. The id goes into the registration link; first_started_at starts the 30-day trial
-- that platform-api computes when no license key is set. A server that already runs gets
-- first_started_at = the time this migration ran, which is the first start this release can see.
-- The table has no user_id: it is server state, not tenant data, so it has no row-level security.
-- It holds no secret (the id is shown to admins only by GET /v1/me, not to other users).
-- A CHECK on a constant column keeps it to one row; nothing updates or deletes it.
-- Platform API reads it through platform_api_reader (SELECT only, already inherited by
-- the service role); no role gets a write privilege, so schema-ownership.yaml needs no entry.
-- Locks: CREATE TABLE on a new table and an INSERT into it; no existing table is locked.
CREATE TABLE IF NOT EXISTS runtime.instance (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
  first_started_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.instance OWNER TO runtime_owner;

INSERT INTO runtime.instance (singleton) VALUES (true) ON CONFLICT DO NOTHING;

GRANT USAGE ON SCHEMA runtime TO platform_api_reader;
GRANT SELECT ON runtime.instance TO platform_api_reader;
