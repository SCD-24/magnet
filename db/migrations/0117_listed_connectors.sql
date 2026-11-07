-- Owning component: operational-store (schema tools; additive, idempotent).
-- Listing columns on tools.mcp_server. Both are nullable so existing rows survive.
ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS listed_id text;
ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS listed_revision text;
