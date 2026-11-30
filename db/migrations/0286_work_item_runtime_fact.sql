-- Owning component: agent-runtime (ADR 0003 WP6 PR5: a runtime fact on a wake that did not run).
-- A wake that is coalesced, held, denied, or skipped (no active version, recipient opted out)
-- leaves an agent.message.dropped event and a chat note, but nothing on the item itself, which is
-- what the agents read. runtime.work_item_runtime_fact writes one fact on the item, with source
-- 'runtime', from a FIXED template chosen by a claim code. No agent or user text goes in: the
-- claim is built here from the code and the item revision only, so it is no way to inject text
-- into another agent's context. The observer is the agent that was not woken;
-- the function checks it is a party to the item.
--
-- Called by the work-item wake subscriber (runtime_service) in the tenant's transaction
-- (app.user_id). The worker role has no EXECUTE. Idempotent: the same code about the same
-- recipient at the same revision is one fact (a replayed event adds nothing). It changes neither
-- the item's rev nor its updated_at nor its taint (a fact moves nothing, 0261). It never raises
-- for a missing item (purged or not the tenant's: returns false), an agent that is no party to
-- the item (false) or a full item (200 facts: false);
-- an unknown code raises 'work_item_invalid'.
CREATE OR REPLACE FUNCTION runtime.work_item_runtime_fact(
  p_item_id public.ulid, p_agent_id public.ulid, p_claim_code text, p_rev integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_claim text;
  v_rows integer;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN false; END IF;
  IF p_item_id IS NULL OR p_agent_id IS NULL OR p_rev IS NULL OR p_rev < 1 THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_claim := CASE p_claim_code
    WHEN 'wake_coalesced' THEN
      'runtime: not woken for rev ' || p_rev || ': it already has an open wake for this item'
    WHEN 'taint_held' THEN
      'runtime: not woken for rev ' || p_rev || ': the wake is held for the owner''s approval'
    WHEN 'guard_denied' THEN
      'runtime: not woken for rev ' || p_rev || ': the Guard denied the wake'
    WHEN 'guard_unavailable' THEN
      'runtime: not woken for rev ' || p_rev || ': the Guard was unavailable'
    WHEN 'no_active_version' THEN
      'runtime: not woken for rev ' || p_rev || ': it has no active definition'
    WHEN 'wake_limit' THEN
      'runtime: not woken for rev ' || p_rev || ': the wake limit for this item or agent is reached'
    WHEN 'recipient_opted_out' THEN
      'runtime: not woken for rev ' || p_rev || ': it does not have the work_item tool'
    ELSE NULL
  END;
  IF v_claim IS NULL THEN RAISE EXCEPTION 'work_item_invalid'; END IF;
  -- The observer must be a party to the item (owner, assigner, the agent it waits on, or an access
  -- row: the same test as work_item_snapshot), so a fact can name no agent that has no part in it.
  IF NOT EXISTS (
    SELECT 1 FROM runtime.work_item i
    WHERE i.id = p_item_id AND i.user_id = v_user
      AND (p_agent_id IN (i.owner_agent_id, i.assigner_agent_id, i.waiting_on_agent_id)
        OR EXISTS (SELECT 1 FROM runtime.work_item_access x
                   WHERE x.item_id = i.id AND x.user_id = i.user_id AND x.agent_id = p_agent_id)))
  THEN RETURN false; END IF;
  IF (SELECT count(*) FROM runtime.work_item_fact f
      WHERE f.item_id = p_item_id AND f.user_id = v_user) >= 200 THEN
    RETURN false;
  END IF;
  INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source)
  VALUES (runtime.plan_new_id(), p_item_id, v_user, v_claim, p_agent_id, 'runtime')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END
$$;
ALTER FUNCTION runtime.work_item_runtime_fact(public.ulid, public.ulid, text, integer)
  OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.work_item_runtime_fact(public.ulid, public.ulid, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.work_item_runtime_fact(public.ulid, public.ulid, text, integer)
  TO runtime_service;
