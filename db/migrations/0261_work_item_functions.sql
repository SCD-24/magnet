SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regtype('runtime.work_caller') IS NULL THEN
    CREATE TYPE runtime.work_caller AS (user_id public.ulid, agent_id public.ulid,
      task_id public.ulid, tainted boolean, labels text[]);
    ALTER TYPE runtime.work_caller OWNER TO runtime_owner;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION registry.agent_live(p_agent_id public.ulid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM registry.agent a
    WHERE coalesce(current_setting('app.user_id', true), '') <> ''
      AND a.id = p_agent_id AND a.owner_id = current_setting('app.user_id', true)
      AND a.archived_at IS NULL)
$$;
ALTER FUNCTION registry.agent_live(public.ulid) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.agent_live(public.ulid) FROM PUBLIC;
GRANT USAGE ON SCHEMA registry TO runtime_owner;
GRANT EXECUTE ON FUNCTION registry.agent_live(public.ulid) TO runtime_owner;

CREATE OR REPLACE FUNCTION event_log.event_thread_id(p_event_id public.ulid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log, public
AS $$
  SELECT e.payload->>'threadId' FROM event_log.event e
  WHERE e.id = p_event_id AND e.user_id = current_setting('app.user_id', true)
$$;
ALTER FUNCTION event_log.event_thread_id(public.ulid) OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.event_thread_id(public.ulid) FROM PUBLIC;
GRANT USAGE ON SCHEMA event_log TO runtime_owner;
GRANT EXECUTE ON FUNCTION event_log.event_thread_id(public.ulid) TO runtime_owner;

CREATE OR REPLACE FUNCTION runtime.work_actor(p_task_id public.ulid, p_tainted boolean)
RETURNS runtime.work_caller LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_agent public.ulid;
  v_taint text[];
  a runtime.work_caller;
BEGIN
  IF coalesce(v_user, '') <> '' THEN
    SELECT t.owner_agent_id, t.inherited_taint INTO v_agent, v_taint
    FROM runtime.task t WHERE t.id = p_task_id AND t.user_id = v_user;
  END IF;
  IF v_agent IS NULL THEN RAISE EXCEPTION 'work_item_task_unknown'; END IF;
  IF EXISTS (SELECT 1 FROM runtime.sub_agent s
             WHERE s.child_task_id = p_task_id AND s.user_id = v_user) THEN
    RAISE EXCEPTION 'work_item_lead_only';
  END IF;
  a.user_id := v_user; a.agent_id := v_agent; a.task_id := p_task_id;
  a.tainted := coalesce(p_tainted, false) OR coalesce(cardinality(v_taint), 0) > 0;
  a.labels := CASE WHEN a.tainted THEN (
    SELECT (array_agg(s.l ORDER BY (s.l <> 'web'), s.l))[1:8]
    FROM (SELECT DISTINCT l FROM unnest(array_append(coalesce(v_taint, '{}'::text[]), 'web')) AS l
          WHERE l ~ '^[a-z][a-z0-9_-]{0,31}$') s) ELSE '{}'::text[] END;
  RETURN a;
END $$;

CREATE OR REPLACE FUNCTION runtime.work_args_ok(p jsonb, p_allowed text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_typeof(p) = 'object'
    AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(p) k WHERE k <> ALL (p_allowed)), false)
$$;
CREATE OR REPLACE FUNCTION runtime.work_ulid_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_typeof(p) = 'string' AND (p #>> '{}') ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$', false)
$$;
CREATE OR REPLACE FUNCTION runtime.work_text_ok(p jsonb, p_max integer) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_typeof(p) = 'string' AND char_length(p #>> '{}') BETWEEN 1 AND p_max
    AND (p #>> '{}') !~ '[\r\n\v\f\u0085\u2028\u2029]' AND (p #>> '{}') ~ '\S', false)
$$;
CREATE OR REPLACE FUNCTION runtime.work_ref_arg_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT coalesce(runtime.work_args_ok(p, ARRAY['kind', 'value'])
    AND jsonb_typeof(p->'kind') = 'string' AND jsonb_typeof(p->'value') = 'string'
    AND runtime.work_ref_ok(p->>'kind', p->>'value'), false)
$$;
CREATE OR REPLACE FUNCTION runtime.work_rev_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_typeof(p) = 'number' AND (p #>> '{}') ~ '^[1-9][0-9]{0,8}$', false)
$$;
CREATE OR REPLACE FUNCTION runtime.work_agent_live(p_agent_id public.ulid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT registry.agent_live(p_agent_id)
$$;

CREATE OR REPLACE FUNCTION runtime.work_load(
  p_item_id public.ulid, a runtime.work_caller, p_lock boolean)
RETURNS runtime.work_item LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v runtime.work_item;
BEGIN
  IF p_lock THEN
    SELECT i.* INTO v FROM runtime.work_item i WHERE i.id = p_item_id AND i.user_id = a.user_id
      AND (i.owner_agent_id = a.agent_id OR i.assigner_agent_id = a.agent_id OR EXISTS (
        SELECT 1 FROM runtime.work_item_access x WHERE x.item_id = i.id AND x.user_id = i.user_id
          AND x.agent_id = a.agent_id))
    FOR UPDATE OF i;
  ELSE
    SELECT i.* INTO v FROM runtime.work_item i WHERE i.id = p_item_id AND i.user_id = a.user_id
      AND (i.owner_agent_id = a.agent_id OR i.assigner_agent_id = a.agent_id OR EXISTS (
        SELECT 1 FROM runtime.work_item_access x WHERE x.item_id = i.id AND x.user_id = i.user_id
          AND x.agent_id = a.agent_id));
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'work_item_not_found'; END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_json(p_item runtime.work_item, p_fact_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object(
    'id', p_item.id, 'title', p_item.title, 'state', p_item.state, 'rev', p_item.rev,
    'owner_agent_id', p_item.owner_agent_id, 'assigner_agent_id', p_item.assigner_agent_id,
    'waiting_on_agent_id', p_item.waiting_on_agent_id,
    'ref', CASE WHEN p_item.ref_kind IS NULL THEN NULL ELSE jsonb_build_object(
      'kind', p_item.ref_kind, 'value', p_item.ref_value, 'source', p_item.ref_source,
      'set_by_agent_id', p_item.ref_set_by_agent_id, 'set_at', p_item.ref_set_at) END,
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

CREATE OR REPLACE FUNCTION runtime.work_item_create(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_ref jsonb := nullif(p_args->'ref', 'null'::jsonb);
  v_thread text;
  v_room public.ulid;
  v_item runtime.work_item;
BEGIN
  IF NOT coalesce((runtime.work_args_ok(p_args, ARRAY['title', 'ref'])
      AND runtime.work_text_ok(p_args->'title', 200)
      AND (v_ref IS NULL OR runtime.work_ref_arg_ok(v_ref))), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('work_item:' || a.user_id || ':' || a.agent_id, 0));
  IF (SELECT count(*) FROM runtime.work_item i WHERE i.user_id = a.user_id
      AND i.owner_agent_id = a.agent_id AND i.state <> 'done') >= 50 THEN
    RAISE EXCEPTION 'work_item_limit';
  END IF;
  SELECT event_log.event_thread_id(t.source_event_id) INTO v_thread
  FROM runtime.task t WHERE t.id = p_task_id AND t.user_id = a.user_id;
  IF v_thread IS NULL OR v_thread !~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$' THEN v_thread := NULL; END IF;
  SELECT r.id INTO v_room FROM runtime.room r WHERE r.id = v_thread AND r.user_id = a.user_id;
  INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, ref_kind, ref_value,
    ref_source, ref_set_by_agent_id, ref_set_at, origin_thread_id, origin_room_id, tainted)
  VALUES (runtime.plan_new_id(), a.user_id, p_args->>'title', 'open', a.agent_id,
    v_ref->>'kind', v_ref->>'value', CASE WHEN v_ref IS NULL THEN NULL ELSE 'self' END,
    CASE WHEN v_ref IS NULL THEN NULL ELSE a.agent_id END,
    CASE WHEN v_ref IS NULL THEN NULL ELSE now() END, v_thread, v_room, a.tainted)
  RETURNING * INTO v_item;
  UPDATE runtime.task SET work_item_id = v_item.id, work_item_rev = v_item.rev
    WHERE id = p_task_id AND user_id = a.user_id AND work_item_id IS NULL;
  RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_show(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
BEGIN
  IF NOT coalesce((runtime.work_args_ok(p_args, ARRAY['item']) AND runtime.work_ulid_ok(p_args->'item')), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  RETURN jsonb_build_object('item', runtime.work_item_json(
    runtime.work_load((p_args->>'item')::public.ulid, a, false), 200));
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_list(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_rows jsonb;
BEGIN
  IF NOT runtime.work_args_ok(p_args, '{}'::text[]) THEN RAISE EXCEPTION 'work_item_invalid'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'state', s.state, 'rev', s.rev)
    ORDER BY s.n), '[]'::jsonb) INTO v_rows
  FROM (SELECT i.id, i.state, i.rev, row_number() OVER (
      ORDER BY (i.state = 'done'), i.updated_at DESC, i.id DESC) AS n
    FROM runtime.work_item i WHERE i.user_id = a.user_id
      AND (i.owner_agent_id = a.agent_id OR i.assigner_agent_id = a.agent_id
        OR i.waiting_on_agent_id = a.agent_id)
    ORDER BY (i.state = 'done'), i.updated_at DESC, i.id DESC LIMIT 26) s
  WHERE s.n <= 25;
  RETURN jsonb_build_object('items', v_rows, 'truncated', (SELECT count(*) FROM runtime.work_item i
    WHERE i.user_id = a.user_id AND (i.owner_agent_id = a.agent_id
      OR i.assigner_agent_id = a.agent_id OR i.waiting_on_agent_id = a.agent_id)) > 25);
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_fact(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_ref jsonb := nullif(p_args->'ref', 'null'::jsonb);
  v_source text := coalesce(p_args->>'source', 'self');
  v_from text := p_args->>'relayed_from';
  v_item runtime.work_item;
  v_id public.ulid;
BEGIN
  IF NOT coalesce((runtime.work_args_ok(p_args,
        ARRAY['item', 'claim', 'ref', 'source', 'relayed_from'])
      AND runtime.work_ulid_ok(p_args->'item') AND runtime.work_text_ok(p_args->'claim', 300)
      AND (v_ref IS NULL OR runtime.work_ref_arg_ok(v_ref))
      AND (NOT (p_args ? 'source') OR (jsonb_typeof(p_args->'source') = 'string'
        AND v_source IN ('self', 'relayed')))
      AND ((v_source = 'relayed') = (p_args ? 'relayed_from'))
      AND (NOT (p_args ? 'relayed_from') OR (runtime.work_ulid_ok(p_args->'relayed_from')
        AND v_from <> a.agent_id))), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  IF v_source = 'relayed' AND NOT runtime.work_agent_live(v_from::public.ulid) THEN
    RAISE EXCEPTION 'work_item_agent_unknown';
  END IF;
  v_item := runtime.work_load((p_args->>'item')::public.ulid, a, true);
  SELECT f.id INTO v_id FROM runtime.work_item_fact f
  WHERE f.item_id = v_item.id AND f.user_id = a.user_id AND f.observer_agent_id = a.agent_id
    AND f.claim = p_args->>'claim' AND coalesce(f.ref_value, '') = coalesce(v_ref->>'value', '')
    AND coalesce(f.ref_kind, '') = coalesce(v_ref->>'kind', '') AND f.source = v_source
    AND coalesce(f.relayed_from_agent_id::text, '') = coalesce(v_from, '');
  IF v_id IS NOT NULL THEN
    -- A repeat is no new fact, but a tainted repeat still taints the fact and the item.
    IF a.tainted THEN
      UPDATE runtime.work_item_fact SET tainted = true WHERE id = v_id AND user_id = a.user_id;
      UPDATE runtime.work_item SET tainted = true, updated_at = now()
        WHERE id = v_item.id AND user_id = a.user_id AND NOT tainted;
      v_item := runtime.work_load(v_item.id, a, true);
    END IF;
    RETURN jsonb_build_object('fact', jsonb_build_object('id', v_id, 'created', false),
      'item', jsonb_build_object('id', v_item.id, 'rev', v_item.rev, 'tainted', v_item.tainted));
  END IF;
  IF (SELECT count(*) FROM runtime.work_item_fact f
      WHERE f.item_id = v_item.id AND f.user_id = a.user_id) >= 200 THEN
    RAISE EXCEPTION 'work_item_limit';
  END IF;
  v_id := runtime.plan_new_id();
  INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source,
    relayed_from_agent_id, ref_kind, ref_value, task_id, tainted)
  VALUES (v_id, v_item.id, a.user_id, p_args->>'claim', a.agent_id, v_source, v_from::public.ulid,
    v_ref->>'kind', v_ref->>'value', a.task_id, a.tainted);
  UPDATE runtime.work_item SET tainted = tainted OR a.tainted, updated_at = now()
    WHERE id = v_item.id AND user_id = a.user_id RETURNING * INTO v_item;
  RETURN jsonb_build_object('fact', jsonb_build_object('id', v_id, 'created', true),
    'item', jsonb_build_object('id', v_item.id, 'rev', v_item.rev, 'tainted', v_item.tainted));
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('work_actor', 'work_args_ok', 'work_ulid_ok', 'work_text_ok',
        'work_ref_arg_ok', 'work_rev_ok', 'work_agent_live', 'work_load', 'work_item_json',
        'work_item_create', 'work_item_show', 'work_item_list', 'work_item_fact')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.work_item_create(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION runtime.work_item_show(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION runtime.work_item_list(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION runtime.work_item_fact(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
