SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_work_item') THEN
    CREATE ROLE agent_worker_work_item NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'agent_worker_work_item', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT agent_worker_work_item TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA runtime TO agent_worker_work_item;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_work_item TO magnet_agent_worker;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION runtime.work_ref_ok(p_kind text, p_value text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(
    p_kind IS NOT NULL AND p_value IS NOT NULL AND char_length(p_value) <= 200
      AND CASE p_kind WHEN 'git_commit' THEN p_value ~ '^[0-9a-f]{40}$' ELSE false END,
    false)
$$;
ALTER FUNCTION runtime.work_ref_ok(text, text) OWNER TO runtime_owner;

CREATE TABLE IF NOT EXISTS runtime.work_item (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  title text NOT NULL,
  state text NOT NULL DEFAULT 'open',
  owner_agent_id public.ulid NOT NULL,
  assigner_agent_id public.ulid,
  waiting_on_agent_id public.ulid,
  ref_kind text,
  ref_value text,
  ref_source text,
  ref_set_by_agent_id public.ulid,
  ref_set_at timestamptz,
  origin_thread_id public.ulid,
  origin_room_id public.ulid,
  tainted boolean NOT NULL DEFAULT false,
  rev integer NOT NULL DEFAULT 1,
  done_by_agent_id public.ulid,
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_item_title_ck CHECK (
    char_length(title) BETWEEN 1 AND 200 AND title !~ '[\r\n\v\f\u0085\u2028\u2029]'),
  CONSTRAINT work_item_state_ck CHECK (
    state IN ('open', 'in_progress', 'waiting', 'blocked', 'done')),
  CONSTRAINT work_item_waiting_state_ck CHECK (
    waiting_on_agent_id IS NULL OR state IN ('waiting', 'blocked')),
  CONSTRAINT work_item_waiting_not_owner_ck CHECK (
    waiting_on_agent_id IS NULL OR waiting_on_agent_id <> owner_agent_id),
  CONSTRAINT work_item_assigner_not_owner_ck CHECK (
    assigner_agent_id IS NULL OR assigner_agent_id <> owner_agent_id),
  CONSTRAINT work_item_ref_value_ck CHECK ((ref_kind IS NULL) = (ref_value IS NULL)),
  CONSTRAINT work_item_ref_source_ck CHECK ((ref_kind IS NULL) = (ref_source IS NULL)),
  CONSTRAINT work_item_ref_ok_ck CHECK (
    ref_kind IS NULL OR runtime.work_ref_ok(ref_kind, ref_value)),
  CONSTRAINT work_item_ref_source_values_ck CHECK (
    ref_source IS NULL OR ref_source IN ('self', 'runtime')),
  CONSTRAINT work_item_rev_ck CHECK (rev >= 1),
  CONSTRAINT work_item_done_at_ck CHECK ((state = 'done') = (done_at IS NOT NULL)),
  CONSTRAINT work_item_id_user_key UNIQUE (id, user_id)
);
CREATE INDEX IF NOT EXISTS work_item_owner_open_idx
  ON runtime.work_item (user_id, owner_agent_id, state) WHERE state <> 'done';
CREATE INDEX IF NOT EXISTS work_item_waiting_on_idx
  ON runtime.work_item (user_id, waiting_on_agent_id) WHERE waiting_on_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_item_updated_idx
  ON runtime.work_item (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS runtime.work_item_access (
  item_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  granted_by_agent_id public.ulid,
  via text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, agent_id),
  CONSTRAINT work_item_access_item_fk FOREIGN KEY (item_id, user_id)
    REFERENCES runtime.work_item (id, user_id) ON DELETE CASCADE,
  CONSTRAINT work_item_access_via_ck CHECK (via IN ('handoff', 'channel', 'waiting_on'))
);
CREATE INDEX IF NOT EXISTS work_item_access_agent_idx
  ON runtime.work_item_access (user_id, agent_id);

CREATE TABLE IF NOT EXISTS runtime.work_item_fact (
  id public.ulid PRIMARY KEY,
  item_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  claim text NOT NULL,
  observer_agent_id public.ulid NOT NULL,
  source text NOT NULL,
  relayed_from_agent_id public.ulid,
  ref_kind text,
  ref_value text,
  task_id public.ulid,
  tainted boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_item_fact_item_fk FOREIGN KEY (item_id, user_id)
    REFERENCES runtime.work_item (id, user_id) ON DELETE CASCADE,
  CONSTRAINT work_item_fact_claim_ck CHECK (
    char_length(claim) BETWEEN 1 AND 300 AND claim !~ '[\r\n\v\f\u0085\u2028\u2029]'),
  CONSTRAINT work_item_fact_source_ck CHECK (source IN ('self', 'runtime', 'relayed')),
  CONSTRAINT work_item_fact_relayed_ck CHECK (
    (relayed_from_agent_id IS NOT NULL) = (source = 'relayed')),
  CONSTRAINT work_item_fact_ref_pair_ck CHECK ((ref_kind IS NULL) = (ref_value IS NULL)),
  CONSTRAINT work_item_fact_ref_ok_ck CHECK (
    ref_kind IS NULL OR runtime.work_ref_ok(ref_kind, ref_value))
);
CREATE UNIQUE INDEX IF NOT EXISTS work_item_fact_dedupe_key
  ON runtime.work_item_fact (item_id, observer_agent_id, md5(claim), coalesce(ref_value, ''));
CREATE INDEX IF NOT EXISTS work_item_fact_item_at_idx ON runtime.work_item_fact (item_id, at);

ALTER TABLE runtime.work_item OWNER TO runtime_owner;
ALTER TABLE runtime.work_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.work_item FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.work_item;
CREATE POLICY tenant_isolation ON runtime.work_item
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.work_item_access OWNER TO runtime_owner;
ALTER TABLE runtime.work_item_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.work_item_access FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.work_item_access;
CREATE POLICY tenant_isolation ON runtime.work_item_access
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.work_item_fact OWNER TO runtime_owner;
ALTER TABLE runtime.work_item_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.work_item_fact FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.work_item_fact;
CREATE POLICY tenant_isolation ON runtime.work_item_fact
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE runtime.task
  ADD COLUMN IF NOT EXISTS work_item_id public.ulid,
  ADD COLUMN IF NOT EXISTS work_item_rev integer;
CREATE INDEX IF NOT EXISTS task_work_item_idx
  ON runtime.task (work_item_id) WHERE work_item_id IS NOT NULL;

CREATE OR REPLACE FUNCTION runtime.purge_agent_work_items(p_agent_id public.ulid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_items integer;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN 0; END IF;
  DELETE FROM runtime.work_item WHERE owner_agent_id = p_agent_id AND user_id = v_user;
  GET DIAGNOSTICS v_items = ROW_COUNT;
  DELETE FROM runtime.work_item_access WHERE agent_id = p_agent_id AND user_id = v_user;
  UPDATE runtime.work_item SET assigner_agent_id = NULL
    WHERE assigner_agent_id = p_agent_id AND user_id = v_user;
  UPDATE runtime.work_item SET waiting_on_agent_id = NULL
    WHERE waiting_on_agent_id = p_agent_id AND user_id = v_user;
  RETURN v_items;
END
$$;
ALTER FUNCTION runtime.purge_agent_work_items(public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_agent_work_items(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_agent_work_items(public.ulid) TO runtime_service;

CREATE OR REPLACE FUNCTION runtime.purge_done_work_items(p_older_than interval)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_items integer;
BEGIN
  IF coalesce(v_user, '') = '' OR p_older_than IS NULL OR p_older_than < interval '0' THEN
    RETURN 0;
  END IF;
  DELETE FROM runtime.work_item
    WHERE user_id = v_user AND state = 'done' AND done_at < now() - p_older_than;
  GET DIAGNOSTICS v_items = ROW_COUNT;
  RETURN v_items;
END
$$;
ALTER FUNCTION runtime.purge_done_work_items(interval) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_done_work_items(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_done_work_items(interval) TO runtime_service;

CREATE OR REPLACE FUNCTION runtime.purge_user_dev_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM runtime.plan WHERE user_id = OLD.id;
  DELETE FROM runtime.sub_agent WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_map WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check_proposal WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_standard WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.work_item WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;
