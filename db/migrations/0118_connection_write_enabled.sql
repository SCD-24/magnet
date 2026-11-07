-- Owning component: operational-store (schema tools; additive, idempotent).
-- Per-connection write switch on tools.oauth_connection. Existing rows default to false (writes off).
-- tool_registry_service already has UPDATE on the table (0116); tenant_isolation still applies.
ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS write_enabled boolean NOT NULL DEFAULT false;
