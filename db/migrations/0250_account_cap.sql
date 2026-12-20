ALTER TABLE registry.account_status DROP CONSTRAINT IF EXISTS account_status_status_check;
ALTER TABLE registry.account_status ADD CONSTRAINT account_status_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'suspended'));

DROP FUNCTION IF EXISTS
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean);
CREATE OR REPLACE FUNCTION registry.ensure_user(
  p_id public.ulid, p_issuer text, p_subject text, p_username text,
  p_email text DEFAULT NULL, p_email_verified boolean DEFAULT false,
  p_name text DEFAULT NULL, p_is_admin_email boolean DEFAULT false,
  p_cap integer DEFAULT NULL
)
RETURNS TABLE (
  id public.ulid, username text, default_agent_id public.ulid, created boolean, status text
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
#variable_conflict use_column
DECLARE
  v_name text := p_username;
  v_suffix int := 0;
  v_email text := NULL;
  v_verified_email text := NULL;
  v_admin boolean;
  v_under_cap boolean := false;
  v_existing public.ulid;
  v_status text;
BEGIN
  IF p_id IS NULL OR p_issuer IS NULL OR p_subject IS NULL OR p_username IS NULL THEN
    RAISE EXCEPTION 'ensure_user requires id, issuer, subject and username';
  END IF;
  -- An unverified email is stored for display only and never matches anything.
  IF p_email IS NOT NULL AND btrim(p_email) <> '' THEN
    v_email := lower(btrim(p_email));
    IF coalesce(p_email_verified, false) THEN
      v_verified_email := v_email;
    END IF;
  END IF;
  v_admin := coalesce(p_is_admin_email, false) AND v_verified_email IS NOT NULL;
  IF v_admin THEN
    -- The account cap lock (same key in decide_account and apply_account_cap).
    PERFORM pg_advisory_xact_lock(hashtextextended('registry.account_cap', 0));
    v_under_cap := (SELECT count(*) FROM registry.account_status s WHERE s.status = 'approved')
      < greatest(coalesce(p_cap, 1), 1);
  END IF;
  LOOP
    SELECT u.id INTO v_existing FROM registry."user" u
      WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject;
    IF FOUND THEN
      -- #977 phase 2: day-granular activity stamp. The WHERE keeps most calls from writing.
      UPDATE registry."user" u SET last_seen_at = now()
        WHERE u.id = v_existing
          AND (u.last_seen_at IS NULL OR u.last_seen_at < now() - interval '1 day');
      IF v_admin AND v_under_cap THEN
        UPDATE registry.account_status s
          SET status = 'approved', email = v_verified_email, email_verified = true
          WHERE s.user_id = v_existing AND s.status = 'pending';
      END IF;
      RETURN QUERY SELECT u.id, u.username, u.default_agent_id, false,
          coalesce(s.status, 'pending')
        FROM registry."user" u LEFT JOIN registry.account_status s ON s.user_id = u.id
        WHERE u.id = v_existing;
      RETURN;
    END IF;
    BEGIN
      INSERT INTO registry."user" (id, username, oidc_issuer, oidc_subject)
        VALUES (p_id, v_name, p_issuer, p_subject);
      IF v_admin AND v_under_cap THEN
        v_status := 'approved';
      ELSIF v_admin THEN
        v_status := 'pending';
      ELSIF v_verified_email IS NOT NULL AND EXISTS (
        SELECT 1 FROM registry.account_status s
          WHERE s.email = v_verified_email AND s.email_verified AND s.status = 'rejected'
      ) THEN
        v_status := 'rejected';
      ELSE
        v_status := 'pending';
      END IF;
      INSERT INTO registry.account_status (user_id, email, email_verified, status)
        VALUES (p_id, v_email, v_verified_email IS NOT NULL, v_status);
      RETURN QUERY SELECT p_id, v_name, NULL::public.ulid, true, v_status;
      RETURN;
    EXCEPTION WHEN unique_violation THEN
      IF EXISTS (SELECT 1 FROM registry."user" u WHERE u.id = p_id) THEN
        IF NOT EXISTS (SELECT 1 FROM registry."user" u
          WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject) THEN
          RAISE EXCEPTION 'user id % already linked to another identity', p_id;
        END IF;
      ELSE
        v_suffix := v_suffix + 1;
        v_name := p_username || v_suffix::text;
      END IF;
    END;
  END LOOP;
END
$$;

DROP FUNCTION IF EXISTS registry.decide_account(public.ulid, public.ulid, text);
CREATE OR REPLACE FUNCTION registry.decide_account(
  p_actor public.ulid, p_target public.ulid, p_status text, p_cap integer DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
DECLARE
  v_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_time text := '';
  v_rand text := '';
  v_event_id text;
  v_type text;
  v_n int;
  v_current text;
BEGIN
  IF p_actor IS NULL OR p_target IS NULL THEN
    RAISE EXCEPTION 'decide_account requires actor and target';
  END IF;
  IF p_status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'decide_account status must be approved or rejected';
  END IF;
  IF p_actor = p_target THEN
    RAISE EXCEPTION 'decide_account actor must differ from target';
  END IF;
  IF p_status = 'approved' THEN
    -- The account cap lock (same key in ensure_user and apply_account_cap).
    PERFORM pg_advisory_xact_lock(hashtextextended('registry.account_cap', 0));
  END IF;
  SELECT s.status INTO v_current FROM registry.account_status s
    WHERE s.user_id = p_target FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % not found', p_target;
  END IF;
  IF NOT ((v_current = 'pending' AND p_status IN ('approved', 'rejected'))
          OR (v_current = 'rejected' AND p_status = 'approved')) THEN
    RAISE EXCEPTION 'invalid account transition % to %', v_current, p_status;
  END IF;
  IF p_status = 'approved' AND
     (SELECT count(*) FROM registry.account_status s WHERE s.status = 'approved')
       >= greatest(coalesce(p_cap, 1), 1) THEN
    RAISE EXCEPTION 'account_cap_reached' USING ERRCODE = 'MA001';
  END IF;
  UPDATE registry.account_status s
    SET status = p_status, decided_by = p_actor, decided_at = now()
    WHERE s.user_id = p_target;
  v_type := 'account.' || p_status;
  FOR v_n IN 1..10 LOOP
    v_time := substr(v_alphabet, (v_ms % 32)::int + 1, 1) || v_time;
    v_ms := v_ms / 32;
  END LOOP;
  FOR v_n IN 1..16 LOOP
    v_rand := v_rand || substr(v_alphabet, floor(random() * 32)::int + 1, 1);
  END LOOP;
  v_event_id := v_time || v_rand;
  INSERT INTO event_log.event (id, task_id, agent_id, type, payload, occurred_at, user_id, source, trust)
    VALUES (v_event_id, NULL, NULL, v_type,
            jsonb_build_object('actor', p_actor, 'target', p_target),
            now(), p_target, 'agent-registry', 'system');
END
$$;

CREATE OR REPLACE FUNCTION registry.apply_account_cap(p_cap integer, p_admin_emails text[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
BEGIN
  -- The account cap lock (same key in ensure_user and decide_account).
  PERFORM pg_advisory_xact_lock(hashtextextended('registry.account_cap', 0));
  WITH admins AS (
    SELECT DISTINCT lower(btrim(e)) AS email
      FROM unnest(coalesce(p_admin_emails, ARRAY[]::text[])) AS e
     WHERE e IS NOT NULL AND btrim(e) <> ''
  ), ranked AS (
    SELECT s.user_id,
           row_number() OVER (
             ORDER BY (s.email_verified AND s.email IN (SELECT a.email FROM admins a)) DESC,
                      coalesce(s.decided_at, s.signed_up_at), s.user_id
           ) AS n
      FROM registry.account_status s
     WHERE s.status IN ('approved', 'suspended')
  )
  UPDATE registry.account_status s
     SET status = CASE WHEN r.n <= greatest(coalesce(p_cap, 1), 1)
                       THEN 'approved' ELSE 'suspended' END
    FROM ranked r
   WHERE s.user_id = r.user_id
     AND s.status <> CASE WHEN r.n <= greatest(coalesce(p_cap, 1), 1)
                          THEN 'approved' ELSE 'suspended' END;
END
$$;

GRANT USAGE ON SCHEMA registry TO platform_api_license;

ALTER FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  OWNER TO registry_owner;
ALTER FUNCTION registry.decide_account(public.ulid, public.ulid, text, integer)
  OWNER TO registry_owner;
ALTER FUNCTION registry.apply_account_cap(integer, text[]) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.decide_account(public.ulid, public.ulid, text, integer)
  FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.apply_account_cap(integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  TO registry_service;
GRANT EXECUTE ON FUNCTION registry.decide_account(public.ulid, public.ulid, text, integer)
  TO registry_service;
GRANT EXECUTE ON FUNCTION registry.apply_account_cap(integer, text[]) TO platform_api_license;
