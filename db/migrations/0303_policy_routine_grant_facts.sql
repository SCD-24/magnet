-- Owning component: policy-engine (the Guard reads a routine's grant; additive, idempotent).
-- Refs #860 (F3, section 1). The Guard stage that refuses an unattended routine's program start
-- the routine's grant (0299) does not cover needs three things it cannot read itself: the routine's
-- spec (agent, kind, event filter, prompt: what spec_hash was taken over), the user's newest grant
-- of the routine, and the database clock. policy.routine_grant_facts returns exactly those for one
-- routine of the calling tenant, as one row, and no row when the tenant has no such routine.
-- SECURITY DEFINER owned by scheduling_owner (the owner of both tables), EXECUTE only for
-- policy_owner. scheduling's tables are FORCE row-level security and tenant_isolation reads
-- app.user_id, which the Guard sets in the transaction that calls this, so the function adds the
-- same filter on the routine and on the grant itself and a missing or other tenant's app.user_id
-- reads nothing. now_s is the database clock in epoch seconds, the same clock that set created_at
-- and expires_at, so a decision never depends on a time an agent or a request supplies.
-- The newest grant is the active one when there is one (revoked_at IS NULL), else the latest
-- revoked, so a refusal can say "revoked" rather than "missing". Nothing is written. Nothing reads
-- the function until the Guard's ROUTINE_GRANT_MODE is switched on, which defaults to off, so
-- behaviour is unchanged.
DROP FUNCTION IF EXISTS policy.routine_grant_facts(text);

CREATE FUNCTION policy.routine_grant_facts(p_routine_id text)
RETURNS TABLE (
  agent_id text,
  kind text,
  event_filter jsonb,
  prompt text,
  now_s bigint,
  has_grant boolean,
  spec_hash text,
  created_at bigint,
  expires_at bigint,
  commands jsonb,
  hosts jsonb,
  limits jsonb,
  revoked_at bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, scheduling, pg_temp
AS $$
  SELECT r.agent_id::text, r.kind, r.event_filter, r.prompt,
         floor(extract(epoch FROM clock_timestamp()))::bigint,
         g.id IS NOT NULL, g.spec_hash, g.created_at, g.expires_at, g.commands, g.hosts, g.limits,
         g.revoked_at
  FROM scheduling.routine r
  LEFT JOIN LATERAL (
    SELECT x.* FROM scheduling.routine_grant x
    WHERE x.routine_id = r.id AND x.user_id = r.user_id
    ORDER BY (x.revoked_at IS NULL) DESC, x.id DESC
    LIMIT 1
  ) g ON true
  WHERE r.id::text = p_routine_id
    AND r.user_id = current_setting('app.user_id', true)
$$;
GRANT CREATE ON SCHEMA policy TO scheduling_owner;
ALTER FUNCTION policy.routine_grant_facts(text) OWNER TO scheduling_owner;
REVOKE CREATE ON SCHEMA policy FROM scheduling_owner;
REVOKE EXECUTE ON FUNCTION policy.routine_grant_facts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.routine_grant_facts(text) TO policy_owner;
