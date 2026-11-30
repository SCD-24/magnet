-- Owning component: operational-store (lets agent-worker read what compacting a thread needs;
-- additive, idempotent). The summariseThread activity runs as agent_worker_writer.
-- 1. runtime.thread_state: SELECT of the summary and fork columns only, so a re-compaction covers
--    the older summary and a fork covers its parents. The tenant_isolation policy of 0273 has no
--    TO clause, so it binds this role; USAGE on schema runtime was granted by 0045.
-- 2. registry.agent_pinned_model: the provider, model and model class of the agent's active
--    definition, which the summary call uses. SECURITY DEFINER as registry_owner, whose
--    registry_owner_read policies (0016) show every tenant's rows, so the function itself filters
--    on the caller's app.user_id and returns nothing when it is unset or not the owner. USAGE on
--    schema registry is needed only to resolve the function name; it exposes no table.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
GRANT SELECT (thread_id, user_id, agent_id, summary, summary_until, parent_thread_id,
  parent_cutoff_at) ON runtime.thread_state TO agent_worker_writer;

CREATE OR REPLACE FUNCTION registry.agent_pinned_model(p_agent_id text)
RETURNS TABLE (model_provider text, model_id text, model_class text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
  SELECT d.spec->'model'->>'provider', d.spec->'model'->>'id', d.spec->>'model_class'
  FROM registry.agent a
  LEFT JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
  WHERE coalesce(current_setting('app.user_id', true), '') <> ''
    AND a.owner_id = current_setting('app.user_id', true)
    AND a.id::text = p_agent_id
$$;
ALTER FUNCTION registry.agent_pinned_model(text) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.agent_pinned_model(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA registry TO agent_worker_writer;
GRANT EXECUTE ON FUNCTION registry.agent_pinned_model(text) TO agent_worker_writer;
