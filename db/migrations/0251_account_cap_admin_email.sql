ALTER TABLE runtime.instance_lease ADD COLUMN IF NOT EXISTS last_error_key_id text;
COMMENT ON COLUMN runtime.instance_lease.last_error_key_id IS
  'Display only: key_id of the key last_error was recorded for. Never drives the account cap.';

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
      -- 0251: keep an approved or suspended account's verified email current, so
      -- apply_account_cap can tell a listed admin. The WHERE keeps most calls from writing.
      IF v_verified_email IS NOT NULL THEN
        UPDATE registry.account_status s
          SET email = v_verified_email, email_verified = true
          WHERE s.user_id = v_existing AND s.status IN ('approved', 'suspended')
            AND (s.email IS DISTINCT FROM v_verified_email OR NOT s.email_verified);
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
             ORDER BY coalesce(s.email_verified AND s.email IN (SELECT a.email FROM admins a),
                               false) DESC,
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

ALTER FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  OWNER TO registry_owner;
ALTER FUNCTION registry.apply_account_cap(integer, text[]) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.apply_account_cap(integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean, integer)
  TO registry_service;
GRANT EXECUTE ON FUNCTION registry.apply_account_cap(integer, text[]) TO platform_api_license;
