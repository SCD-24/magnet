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
