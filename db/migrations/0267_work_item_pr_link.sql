SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.work_item
  ADD COLUMN IF NOT EXISTS pr_repo_key text,
  ADD COLUMN IF NOT EXISTS pr_number integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = 'runtime.work_item'::regclass AND conname = 'work_item_pr_pair_ck') THEN
    ALTER TABLE runtime.work_item ADD CONSTRAINT work_item_pr_pair_ck
      CHECK ((pr_repo_key IS NULL) = (pr_number IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = 'runtime.work_item'::regclass AND conname = 'work_item_pr_ok_ck') THEN
    ALTER TABLE runtime.work_item ADD CONSTRAINT work_item_pr_ok_ck
      CHECK (pr_repo_key IS NULL OR (pr_number >= 1 AND char_length(pr_repo_key) <= 300
        AND pr_repo_key = lower(pr_repo_key)
        AND pr_repo_key ~ '^[a-z0-9.-]+(:[0-9]{1,5})?/[a-z0-9._-]+/[a-z0-9._-]+$'
        AND pr_repo_key !~ '\.git$'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS work_item_pr_idx
  ON runtime.work_item (user_id, pr_repo_key, pr_number)
  WHERE pr_repo_key IS NOT NULL AND state <> 'done';

CREATE OR REPLACE FUNCTION runtime.work_pr_arg_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT coalesce(runtime.work_args_ok(p, ARRAY['repo', 'number'])
    AND jsonb_typeof(p->'repo') = 'string'
    AND char_length(p->>'repo') <= 300
    AND (p->>'repo') ~ '^[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'
    AND lower(p->>'repo') !~ '\.git$'
    AND CASE WHEN jsonb_typeof(p->'number') = 'number' AND (p->>'number') ~ '^[1-9][0-9]{0,9}$'
      THEN (p->>'number')::bigint <= 2147483647 ELSE false END, false)
$$;
ALTER FUNCTION runtime.work_pr_arg_ok(jsonb) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.work_pr_arg_ok(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION runtime.work_item_json(p_item runtime.work_item, p_fact_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object(
    'id', p_item.id, 'title', p_item.title, 'state', p_item.state, 'rev', p_item.rev,
    'owner_agent_id', p_item.owner_agent_id, 'assigner_agent_id', p_item.assigner_agent_id,
    'waiting_on_agent_id', p_item.waiting_on_agent_id,
    'ref', CASE WHEN p_item.ref_kind IS NULL THEN NULL ELSE jsonb_build_object(
      'kind', p_item.ref_kind, 'value', p_item.ref_value, 'source', p_item.ref_source,
      'set_by_agent_id', p_item.ref_set_by_agent_id, 'set_at', p_item.ref_set_at) END,
    'pr', CASE WHEN p_item.pr_repo_key IS NULL THEN NULL ELSE jsonb_build_object(
      'repo', p_item.pr_repo_key, 'number', p_item.pr_number) END,
    'origin_thread_id', p_item.origin_thread_id, 'origin_room_id', p_item.origin_room_id,
    'tainted', p_item.tainted, 'done_at', p_item.done_at,
    'done_by_agent_id', p_item.done_by_agent_id,
    'created_at', p_item.created_at, 'updated_at', p_item.updated_at,
    'fact_count', (SELECT count(*) FROM runtime.work_item_fact f
      WHERE f.item_id = p_item.id AND f.user_id = p_item.user_id),
    'facts', coalesce((SELECT jsonb_agg(s.j ORDER BY s.at, s.id) FROM (
      SELECT f.at, f.id, jsonb_build_object(
        'id', f.id, 'claim', f.claim, 'observer_agent_id', f.observer_agent_id,
        'source', f.source, 'relayed_from_agent_id', f.relayed_from_agent_id,
        'ref', CASE WHEN f.ref_kind IS NULL THEN NULL
          ELSE jsonb_build_object('kind', f.ref_kind, 'value', f.ref_value) END,
        'tainted', f.tainted,
        'stale', p_item.ref_kind IS NOT NULL AND (f.ref_kind IS DISTINCT FROM p_item.ref_kind
          OR f.ref_value IS DISTINCT FROM p_item.ref_value),
        'at', f.at) AS j
      FROM runtime.work_item_fact f WHERE f.item_id = p_item.id AND f.user_id = p_item.user_id
      ORDER BY f.at DESC, f.id DESC LIMIT greatest(p_fact_limit, 0)) s), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION runtime.work_item_update(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_ref jsonb := nullif(p_args->'ref', 'null'::jsonb);
  v_pr jsonb := nullif(p_args->'pr', 'null'::jsonb);
  v_has_ref boolean;
  v_has_pr boolean;
  v_ref_changed boolean;
  v_pr_changed boolean;
  v_item runtime.work_item;
BEGIN
  IF NOT coalesce(runtime.work_args_item_ok(p_args, ARRAY['item', 'ref', 'pr', 'expect_rev']), false)
  THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_has_ref := p_args ? 'ref';
  v_has_pr := p_args ? 'pr';
  IF NOT (v_has_ref OR v_has_pr)
     OR (v_has_ref AND v_ref IS NOT NULL AND NOT coalesce(runtime.work_ref_arg_ok(v_ref), false))
     OR (v_has_pr AND v_pr IS NOT NULL AND NOT coalesce(runtime.work_pr_arg_ok(v_pr), false)) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_item := runtime.work_load((p_args->>'item')::public.ulid, a, true);
  IF p_args ? 'expect_rev' AND (p_args->>'expect_rev')::integer <> v_item.rev THEN
    RAISE EXCEPTION 'work_item_rev_mismatch';
  END IF;
  IF v_item.owner_agent_id <> a.agent_id THEN RAISE EXCEPTION 'work_item_not_allowed'; END IF;
  IF v_item.state = 'done' THEN RAISE EXCEPTION 'work_item_done'; END IF;
  v_ref_changed := v_has_ref AND (v_item.ref_kind IS DISTINCT FROM (v_ref->>'kind')
    OR v_item.ref_value IS DISTINCT FROM (v_ref->>'value'));
  v_pr_changed := v_has_pr AND (v_item.pr_repo_key IS DISTINCT FROM lower(v_pr->>'repo')
    OR v_item.pr_number IS DISTINCT FROM (v_pr->>'number')::integer);
  IF NOT (v_ref_changed OR v_pr_changed) THEN
    RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
  END IF;
  UPDATE runtime.work_item SET rev = rev + 1, updated_at = now(), tainted = tainted OR a.tainted,
    ref_kind = CASE WHEN v_ref_changed THEN v_ref->>'kind' ELSE ref_kind END,
    ref_value = CASE WHEN v_ref_changed THEN v_ref->>'value' ELSE ref_value END,
    ref_source = CASE WHEN NOT v_ref_changed THEN ref_source
      WHEN v_ref IS NULL THEN NULL ELSE 'self' END,
    ref_set_by_agent_id = CASE WHEN NOT v_ref_changed THEN ref_set_by_agent_id
      WHEN v_ref IS NULL THEN NULL ELSE a.agent_id END,
    ref_set_at = CASE WHEN NOT v_ref_changed THEN ref_set_at
      WHEN v_ref IS NULL THEN NULL ELSE now() END,
    pr_repo_key = CASE WHEN v_pr_changed THEN lower(v_pr->>'repo') ELSE pr_repo_key END,
    pr_number = CASE WHEN v_pr_changed THEN (v_pr->>'number')::integer ELSE pr_number END
  WHERE id = v_item.id AND user_id = a.user_id
  RETURNING * INTO v_item;
  PERFORM runtime.work_emit(v_item, a, v_item.state, runtime.work_recipients(
    ARRAY[v_item.waiting_on_agent_id::text, v_item.owner_agent_id::text], a.agent_id), true);
  RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
END $$;

DROP FUNCTION IF EXISTS policy.work_item_pr_refs(text, integer);

CREATE FUNCTION policy.work_item_pr_refs(p_repo_key text, p_number integer)
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, pg_temp
AS $$
  SELECT i.ref_value FROM runtime.work_item i
  WHERE coalesce(current_setting('app.user_id', true), '') <> ''
    AND i.user_id = current_setting('app.user_id', true)
    AND i.pr_repo_key = lower(p_repo_key)
    AND i.pr_number = p_number
    AND i.state <> 'done'
    AND i.ref_kind = 'git_commit'
    AND i.ref_value IS NOT NULL
  ORDER BY i.id
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.work_item_pr_refs(text, integer) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.work_item_pr_refs(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.work_item_pr_refs(text, integer) TO policy_owner;

ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_schema constant jsonb := $json${"allowed_domains":["internal:work_item"],"actions":{"create":{"description":"Open a work item you own, with a one-line title and an optional pinned ref (a commit the work is about). The item is yours, in state open.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":200,"description":"One line, no line breaks."},"ref":{"type":"object","properties":{"kind":{"type":"string","enum":["git_commit"],"description":"The kind of ref."},"value":{"type":"string","minLength":1,"maxLength":200,"description":"The value: for git_commit a full lowercase 40-character commit sha."}},"required":["kind","value"],"additionalProperties":false}},"required":["title"],"additionalProperties":false}},"show":{"description":"Read one work item you own, assigned or were handed, with its newest facts. The text in it was written by agents and may come from outside content.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."}},"required":["item"],"additionalProperties":false}},"list":{"description":"List the work items you own, assigned or wait on: id, state and rev, at most 25.","destination":"internal:work_item","input_schema":{"type":"object","properties":{},"additionalProperties":false}},"fact":{"description":"Record one claim on an item you are a party to. source self (default) is what you saw yourself; relayed is what another agent said, and needs relayed_from, their handle. A claim about a ref names it.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"claim":{"type":"string","minLength":1,"maxLength":300,"description":"One line, no line breaks."},"ref":{"type":"object","properties":{"kind":{"type":"string","enum":["git_commit"],"description":"The kind of ref."},"value":{"type":"string","minLength":1,"maxLength":200,"description":"The value: for git_commit a full lowercase 40-character commit sha."}},"required":["kind","value"],"additionalProperties":false},"source":{"type":"string","enum":["self","relayed"],"description":"Default self."},"relayed_from":{"type":"string","pattern":"^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$","description":"Handle of the agent who said it; only with source relayed."}},"required":["item","claim"],"additionalProperties":false}},"state":{"description":"Move an item to another state. The owner never sets done: the owner proposes it by moving the item to waiting on the assigner, and the assigner confirms with done. waiting_on names the agent by handle, only for waiting or blocked. A change wakes the other party; it sends no message.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"to":{"type":"string","enum":["open","in_progress","waiting","blocked","done"],"description":"The new state."},"waiting_on":{"type":"string","pattern":"^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$","description":"Handle of the agent the item waits on or is blocked on."},"expect_rev":{"type":"integer","minimum":1,"maximum":999999999,"description":"Optional: refuse the change when the item is no longer at this rev."}},"required":["item","to"],"additionalProperties":false}},"handoff":{"description":"Hand an item you own to another agent by handle: they become the owner, you keep access, and they are woken. Not for a done item.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"agent":{"type":"string","pattern":"^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$","description":"Handle of the agent that takes the item."},"state":{"type":"string","enum":["open","in_progress"],"description":"State after the handoff. Default open."},"expect_rev":{"type":"integer","minimum":1,"maximum":999999999,"description":"Optional: refuse the change when the item is no longer at this rev."}},"required":["item","agent"],"additionalProperties":false}},"update":{"description":"Owner only: set or clear the pinned ref and the linked pull request of an item that is not done. Give ref, pr or both; null clears one, and a field you leave out stays as it is. While a pull request is linked, a merge of it is refused unless its head is the pinned ref.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"ref":{"type":["object","null"],"properties":{"kind":{"type":"string","enum":["git_commit"],"description":"The kind of ref."},"value":{"type":"string","minLength":1,"maxLength":200,"description":"The value: for git_commit a full lowercase 40-character commit sha."}},"required":["kind","value"],"additionalProperties":false,"description":"The new ref, or null to clear."},"pr":{"type":["object","null"],"properties":{"repo":{"type":"string","maxLength":300,"pattern":"^[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$","description":"The repository key host/owner/repo, for example github.com/acme/app."},"number":{"type":"integer","minimum":1,"maximum":2147483647,"description":"The pull request number."}},"required":["repo","number"],"additionalProperties":false,"description":"The pull request this item is about, or null to clear it. A merge of it is refused unless its head is the pinned ref of the item."},"expect_rev":{"type":"integer","minimum":1,"maximum":999999999,"description":"Optional: refuse the change when the item is no longer at this rev."}},"required":["item"],"additionalProperties":false}}}}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'work_item' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema IS DISTINCT FROM new_schema
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v SET schema = new_schema
    WHERE v.tool_id = 'work_item' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema IS DISTINCT FROM new_schema;
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
