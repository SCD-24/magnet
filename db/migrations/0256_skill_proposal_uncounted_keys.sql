-- Owning component: operational-store (skill proposal cap ignores hidden keys; idempotent).
-- runtime.file_skill_proposal (0127) gains a 10th argument, p_uncounted_keys: the skill keys the
-- calling agent cannot see now. The agent worker passes the NATIVE_DEVELOPMENT_SKILL_KEYS of
-- packages/api-contract/src/skills.ts while NATIVE_DEVELOPMENT is off, and none while it is on.
-- 1. A filing of a counted key leaves pending proposals of uncounted keys out of the cap of 3, so
--    proposals the user cannot review now do not hold the agent's slots. They stay pending and
--    count again once the flag is on.
-- 2. A filing of an uncounted key counts every pending proposal, so one agent has at most 3 of
--    them and at most 6 pending proposals in all.
-- The 9-argument function is dropped first, so there is one function and a 9-argument call
-- resolves to it through the default (none uncounted, the 0127 behaviour). The body is otherwise
-- 0127's. A rerun drops nothing and replaces the function with itself.
DROP FUNCTION IF EXISTS runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean);

CREATE OR REPLACE FUNCTION runtime.file_skill_proposal(
  p_agent_id public.ulid,
  p_task_id public.ulid,
  p_key text,
  p_kind text,
  p_name text,
  p_description text,
  p_instructions text,
  p_base_hash text,
  p_from_outside boolean,
  p_uncounted_keys text[] DEFAULT '{}'
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public
AS $$
DECLARE
  crockford constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_user text := current_setting('app.user_id');
  v_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  -- Bytes 0-5 of a v4 uuid are fully random; two uuids give the 80 random bits of a ULID.
  v_rand bytea := substring(uuid_send(gen_random_uuid()) FROM 1 FOR 5)
    || substring(uuid_send(gen_random_uuid()) FROM 1 FOR 5);
  v_half bigint;
  v_id text := '';
  v_uncounted text[] := COALESCE(p_uncounted_keys, '{}');
  i int;
BEGIN
  IF char_length(p_instructions) > 16000 THEN
    RAISE EXCEPTION 'proposal_too_large';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('skill_proposal:' || v_user || ':' || p_agent_id, 0));
  IF (SELECT count(*) FROM runtime.skill_proposal
      WHERE user_id = v_user AND agent_id = p_agent_id AND status = 'pending'
        AND (p_key = ANY(v_uncounted) OR NOT key = ANY(v_uncounted))) >= 3 THEN
    RAISE EXCEPTION 'proposal_cap';
  END IF;

  -- ULID: 10 characters of millisecond time, then 16 of randomness (two 40-bit halves).
  FOR i IN 1..10 LOOP
    v_id := substr(crockford, (v_ms % 32)::int + 1, 1) || v_id;
    v_ms := v_ms / 32;
  END LOOP;
  FOR h IN 0..1 LOOP
    v_half := 0;
    FOR i IN 0..4 LOOP
      v_half := v_half * 256 + get_byte(v_rand, h * 5 + i);
    END LOOP;
    FOR i IN REVERSE 7..0 LOOP
      v_id := v_id || substr(crockford, ((v_half >> (i * 5)) & 31)::int + 1, 1);
    END LOOP;
  END LOOP;

  INSERT INTO runtime.skill_proposal (id, user_id, agent_id, task_id, key, kind, name, description,
    instructions, base_hash, from_outside_content)
  VALUES (v_id, v_user, p_agent_id, p_task_id, p_key, p_kind, p_name, p_description,
    p_instructions, p_base_hash, p_from_outside);
  RETURN v_id;
END
$$;
ALTER FUNCTION runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean, text[])
  OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean, text[])
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.file_skill_proposal(public.ulid, public.ulid, text, text, text, text, text, text, boolean, text[])
  TO agent_worker_skills;
