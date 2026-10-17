-- Owning component: operational-store (agent message text read grant; additive, idempotent).
-- Lets platform-api serve agent-to-agent message text to the owning tenant (issue #78).
-- This supersedes the 0020 "readers never get the text column" note for platform_api_reader only:
-- no other role gains access, no write grants are added, and the tenant_isolation RLS policy on
-- runtime.agent_message still scopes every read to the caller's tenant.
GRANT SELECT (text) ON runtime.agent_message TO platform_api_reader;
