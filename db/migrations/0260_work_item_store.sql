-- Owning component: operational-store (the work-item store of ADR 0003, WP1; additive,
-- idempotent apart from the CREATE OR REPLACE of the user-delete function, which replaces the
-- newest definition, 0218, with the same body plus one statement).
-- 1. Role agent_worker_work_item, as 0177 does for agent_worker_plan. It gets no table
--    privilege, now or later: from WP2 on it only executes functions.
-- 2. runtime.work_ref_ok(kind, value): the one place that says which pinned refs are valid.
-- 3. Three tenant-isolated tables in schema runtime, owned by runtime_owner, row-level security
--    enabled and forced: work_item, work_item_access (one row per agent per item) and
--    work_item_fact. Both child tables carry user_id and go with their item (ON DELETE CASCADE).
--    No plan link (deferred). No grant of any table to any role.
-- 4. runtime.task gains work_item_id and work_item_rev (nullable, no foreign key: tasks are purged
--    separately) and a partial index on work_item_id.
-- 5. runtime.purge_agent_work_items(agent) removes a deleted agent's items and access rows and
--    clears its waiting_on and assigner references; runtime.purge_done_work_items(interval) removes
--    done items older than the interval. Both act on the current tenant only. Neither is scheduled.
-- 6. User delete: runtime.purge_user_dev_settings (0218) also removes the user's work items.
-- Deploy: the first statement sets lock_timeout to 5s. The ALTER of runtime.task and its index
-- need a short lock on that table; on a lock timeout nothing has changed, run the migration
-- again. Forward-only: a defect is fixed by a later migration (CREATE OR REPLACE for functions,
-- ALTER for constraints), never by editing this file or dropping the tables.
SET LOCAL lock_timeout = '5s';

-- 1. Role.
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

-- The dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_work_item TO magnet_agent_worker;
  END IF;
END
$$;

-- 2. Pinned ref check. git_commit is a full lowercase hex object id. Every other kind is refused
-- until a later migration widens this function with CREATE OR REPLACE; rows already stored are not
-- checked again. The value is capped at 200 characters for kinds to come. Never NULL: a CHECK
-- treats NULL as a pass.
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

-- 3. Tables.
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
  -- Target of the composite foreign keys below: a child row cannot name another user's item.
  CONSTRAINT work_item_id_user_key UNIQUE (id, user_id)
);
CREATE INDEX IF NOT EXISTS work_item_owner_open_idx
  ON runtime.work_item (user_id, owner_agent_id, state) WHERE state <> 'done';
CREATE INDEX IF NOT EXISTS work_item_waiting_on_idx
  ON runtime.work_item (user_id, waiting_on_agent_id) WHERE waiting_on_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_item_updated_idx
  ON runtime.work_item (user_id, updated_at DESC);

-- One row per agent per item: the agents an item was handed to, reached by a channel, or is
-- waiting on, besides its owner and assigner (columns of the item).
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

-- A fact says who observed a claim and how: self (the writer saw it), runtime (written by the
-- runtime only) or relayed (another agent said it, named in relayed_from_agent_id).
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
-- The same observer saying the same thing about the same ref twice is one fact.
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

-- 4. The item a task was woken for, and its revision then. No foreign key.
ALTER TABLE runtime.task
  ADD COLUMN IF NOT EXISTS work_item_id public.ulid,
  ADD COLUMN IF NOT EXISTS work_item_rev integer;
CREATE INDEX IF NOT EXISTS task_work_item_idx
  ON runtime.task (work_item_id) WHERE work_item_id IS NOT NULL;

-- 5. Purge. A deleted agent's items go with their facts and access rows (cascade); its access
-- rows on other agents' items go; it stops being an assigner or the agent an item waits on. An
-- item that waited on it keeps its state. Returns the number of items removed. Like
-- purge_agent_plans (0177) it does not check that the agent still exists.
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

-- Done items older than the interval, in the current tenant; the caller passes 30 days. A NULL
-- or negative interval removes nothing. Not scheduled by this migration.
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

-- 6. User delete: the body of 0218 plus the user's work items (their facts and access rows go by
-- cascade).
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
