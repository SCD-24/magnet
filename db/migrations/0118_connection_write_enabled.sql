ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS write_enabled boolean NOT NULL DEFAULT false;
