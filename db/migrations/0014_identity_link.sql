-- Owning component: operational-store (schema registry; links users to OIDC subjects).
ALTER TABLE registry."user" ADD COLUMN IF NOT EXISTS oidc_issuer text;
ALTER TABLE registry."user" ADD COLUMN IF NOT EXISTS oidc_subject text;
CREATE UNIQUE INDEX IF NOT EXISTS user_oidc_identity_key
  ON registry."user" (oidc_issuer, oidc_subject);

-- registry."user" is FORCE RLS keyed on app.user_id, which is unknown before
-- the identity is resolved. These functions (SECURITY DEFINER, owned by
-- registry_owner) need access first; the current_user check holds only inside
-- them (or an explicit SET ROLE), never in an ordinary tenant session.
DROP POLICY IF EXISTS identity_link ON registry."user";
CREATE POLICY identity_link ON registry."user" FOR ALL TO registry_owner
  USING (current_user = 'registry_owner')
  WITH CHECK (current_user = 'registry_owner');

CREATE OR REPLACE FUNCTION registry.resolve_user(p_issuer text, p_subject text)
RETURNS public.ulid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT u.id FROM registry."user" u
  WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject
$$;

-- Returns the existing user for (issuer, subject) or inserts one. A username
-- collision with another user appends a numeric suffix.
CREATE OR REPLACE FUNCTION registry.ensure_user(
  p_id public.ulid, p_issuer text, p_subject text, p_username text
)
RETURNS TABLE (id public.ulid, username text, default_agent_id public.ulid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
#variable_conflict use_column
DECLARE
  v_name text := p_username;
  v_suffix int := 0;
BEGIN
  IF p_id IS NULL OR p_issuer IS NULL OR p_subject IS NULL OR p_username IS NULL THEN
    RAISE EXCEPTION 'ensure_user requires id, issuer, subject and username';
  END IF;
  LOOP
    RETURN QUERY SELECT u.id, u.username, u.default_agent_id, false
      FROM registry."user" u WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject;
    IF FOUND THEN RETURN; END IF;
    BEGIN
      INSERT INTO registry."user" (id, username, oidc_issuer, oidc_subject)
        VALUES (p_id, v_name, p_issuer, p_subject);
      RETURN QUERY SELECT p_id, v_name, NULL::public.ulid, true;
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

ALTER FUNCTION registry.resolve_user(text, text) OWNER TO registry_owner;
ALTER FUNCTION registry.ensure_user(public.ulid, text, text, text) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.resolve_user(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.ensure_user(public.ulid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.resolve_user(text, text) TO registry_service;
GRANT EXECUTE ON FUNCTION registry.ensure_user(public.ulid, text, text, text) TO registry_service;
