-- Owning component: policy-engine (task taint floor for the Policy Guard; additive, idempotent).
-- 1. policy.taint_task: on ALLOW the Policy Guard adds a turn's taint labels to the task's
--    runtime.task.inherited_taint (0105). Its role has no UPDATE on runtime.task, so it gets this one
--    write instead of the column, as with policy.run_is_live (0095): SECURITY DEFINER owned by
--    runtime_owner, EXECUTE only for policy_owner. runtime_owner owns runtime.task, and forced
--    row-level security still applies to it through tenant_isolation, which the function's own
--    app.user_id filter matches. Labels already present and NULL labels are skipped, existing labels
--    keep their order, and a task of another tenant or an unknown task is left untouched.
-- 2. task_inherited_taint_grows: inherited_taint can only grow. Every UPDATE of runtime.task, by
--    any role (runtime_service has table-level UPDATE, 0012), must keep every old label.
DROP FUNCTION IF EXISTS policy.taint_task(public.ulid, text[]);

CREATE FUNCTION policy.taint_task(p_task_id public.ulid, p_labels text[])
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  UPDATE runtime.task t
  SET inherited_taint = t.inherited_taint || ARRAY(
    SELECT DISTINCT l FROM unnest(p_labels) AS l
    WHERE l IS NOT NULL AND NOT (l = ANY (t.inherited_taint))
  )
  WHERE t.id = p_task_id
    AND t.user_id = current_setting('app.user_id', true)
    AND NOT (array_remove(p_labels, NULL) <@ t.inherited_taint)
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.taint_task(public.ulid, text[]) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.taint_task(public.ulid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.taint_task(public.ulid, text[]) TO policy_owner;

CREATE OR REPLACE FUNCTION runtime.task_inherited_taint_grows() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (NEW.inherited_taint @> OLD.inherited_taint) THEN
    RAISE EXCEPTION 'task % inherited_taint can only grow', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'task_inherited_taint_grows';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS task_inherited_taint_grows ON runtime.task;
CREATE TRIGGER task_inherited_taint_grows BEFORE UPDATE ON runtime.task
  FOR EACH ROW EXECUTE FUNCTION runtime.task_inherited_taint_grows();
