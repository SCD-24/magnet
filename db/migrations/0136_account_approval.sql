-- Owning component: operational-store (schema registry; account approval gate, idempotent).
-- 1. registry.account_status: one row per user with its approval state. FORCE RLS with no tenant
--    policy, so only registry_owner (current_user check, as identity_link in 0014) reads or writes
--    it, through the SECURITY DEFINER functions below. Every existing user is backfilled approved;
--    a user with no row counts as pending (fail closed). No admin flag and no token display name
--    is stored. email is kept for display only, with email_verified; only a verified email is
--    ever matched (admin auto-approve, rejected re-sign-up).
-- 2. registry.ensure_user gains email, verified flag, name (accepted, ignored) and admin-email
--    arguments (defaults keep the old 4-argument call working) and returns status. The admin-email
--    flag only auto-approves a new user or promotes an existing pending one.
--    list_pending_accounts / list_rejected_accounts return username, email, email_verified,
--    signed_up_at.
-- 3. registry.list_pending_accounts / get_account_status / decide_account: EXECUTE for
--    registry_service only. decide_account allows pending->approved, pending->rejected and
--    rejected->approved, and never an actor deciding on itself.
-- 4. decide_account appends account.approved / account.rejected to event_log.event as
--    registry_owner, narrowed by a policy (system trust, source agent-registry). Both types are
--    platform-internal, so they join scheduler_subscriber_read's NOT IN list (keep it in step with
--    EVENT_TYPES in packages/runtime-contracts/src/index.ts).

CREATE TABLE IF NOT EXISTS registry.account_status (
  user_id public.ulid PRIMARY KEY REFERENCES registry."user" (id) ON DELETE CASCADE,
  email text CHECK (email IS NULL OR email = lower(email)),
  email_verified boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  signed_up_at timestamptz NOT NULL DEFAULT now(),
  decided_by public.ulid,
  decided_at timestamptz
);
ALTER TABLE registry.account_status OWNER TO registry_owner;
ALTER TABLE registry.account_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.account_status FORCE ROW LEVEL SECURITY;
REVOKE ALL ON registry.account_status FROM PUBLIC;
CREATE INDEX IF NOT EXISTS account_status_rejected_email_idx
  ON registry.account_status (email) WHERE status = 'rejected';

DROP POLICY IF EXISTS account_owner ON registry.account_status;
CREATE POLICY account_owner ON registry.account_status FOR ALL TO registry_owner
  USING (current_user = 'registry_owner')
  WITH CHECK (current_user = 'registry_owner');

-- One-shot backfill, run as registry_owner (registry."user" is FORCE RLS), then dropped.
CREATE OR REPLACE FUNCTION registry.backfill_account_status_once() RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  INSERT INTO registry.account_status (user_id, email, status)
  SELECT u.id, NULL, 'approved' FROM registry."user" u
  ON CONFLICT (user_id) DO NOTHING
$$;
ALTER FUNCTION registry.backfill_account_status_once() OWNER TO registry_owner;
SELECT registry.backfill_account_status_once();
DROP FUNCTION registry.backfill_account_status_once();

-- ensure_user: replaced (the return type changes), old 4-argument calls still resolve via defaults.
DROP FUNCTION IF EXISTS registry.ensure_user(public.ulid, text, text, text);
CREATE OR REPLACE FUNCTION registry.ensure_user(
  p_id public.ulid, p_issuer text, p_subject text, p_username text,
  p_email text DEFAULT NULL, p_email_verified boolean DEFAULT false,
  p_name text DEFAULT NULL, p_is_admin_email boolean DEFAULT false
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
  LOOP
    SELECT u.id INTO v_existing FROM registry."user" u
      WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject;
    IF FOUND THEN
      IF v_admin THEN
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
      IF v_admin THEN
        v_status := 'approved';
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

DROP FUNCTION IF EXISTS registry.list_pending_accounts();
CREATE OR REPLACE FUNCTION registry.list_pending_accounts()
RETURNS TABLE (
  user_id public.ulid, username text, email text, email_verified boolean,
  signed_up_at timestamptz, status text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT s.user_id, u.username, s.email, s.email_verified, s.signed_up_at, s.status
  FROM registry.account_status s JOIN registry."user" u ON u.id = s.user_id
  WHERE s.status = 'pending'
  ORDER BY s.signed_up_at, s.user_id
$$;

CREATE OR REPLACE FUNCTION registry.list_rejected_accounts()
RETURNS TABLE (
  user_id public.ulid, username text, email text, email_verified boolean,
  signed_up_at timestamptz, status text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT s.user_id, u.username, s.email, s.email_verified, s.signed_up_at, s.status
  FROM registry.account_status s JOIN registry."user" u ON u.id = s.user_id
  WHERE s.status = 'rejected'
  ORDER BY s.signed_up_at, s.user_id
$$;

CREATE OR REPLACE FUNCTION registry.get_account_status(p_user public.ulid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT coalesce(
    (SELECT s.status FROM registry.account_status s WHERE s.user_id = p_user),
    'pending')
$$;

-- The event_log append the function performs as registry_owner.
GRANT USAGE ON SCHEMA event_log TO registry_owner;
GRANT INSERT ON event_log.event TO registry_owner;
DROP POLICY IF EXISTS registry_owner_insert_types ON event_log.event;
CREATE POLICY registry_owner_insert_types ON event_log.event
  AS PERMISSIVE FOR INSERT TO registry_owner
  WITH CHECK (
    type IN ('account.approved', 'account.rejected')
    AND trust = 'system' AND source = 'agent-registry'
  );

CREATE OR REPLACE FUNCTION registry.decide_account(
  p_actor public.ulid, p_target public.ulid, p_status text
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
  SELECT s.status INTO v_current FROM registry.account_status s
    WHERE s.user_id = p_target FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % not found', p_target;
  END IF;
  IF NOT ((v_current = 'pending' AND p_status IN ('approved', 'rejected'))
          OR (v_current = 'rejected' AND p_status = 'approved')) THEN
    RAISE EXCEPTION 'invalid account transition % to %', v_current, p_status;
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

ALTER FUNCTION registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean)
  OWNER TO registry_owner;
ALTER FUNCTION registry.list_pending_accounts() OWNER TO registry_owner;
ALTER FUNCTION registry.list_rejected_accounts() OWNER TO registry_owner;
ALTER FUNCTION registry.get_account_status(public.ulid) OWNER TO registry_owner;
ALTER FUNCTION registry.decide_account(public.ulid, public.ulid, text) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.list_pending_accounts() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.list_rejected_accounts() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.get_account_status(public.ulid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION registry.decide_account(public.ulid, public.ulid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  registry.ensure_user(public.ulid, text, text, text, text, boolean, text, boolean)
  TO registry_service;
GRANT EXECUTE ON FUNCTION registry.list_pending_accounts() TO registry_service;
GRANT EXECUTE ON FUNCTION registry.list_rejected_accounts() TO registry_service;
GRANT EXECUTE ON FUNCTION registry.get_account_status(public.ulid) TO registry_service;
GRANT EXECUTE ON FUNCTION registry.decide_account(public.ulid, public.ulid, text) TO registry_service;

DROP POLICY IF EXISTS scheduler_subscriber_read ON event_log.event;
CREATE POLICY scheduler_subscriber_read ON event_log.event
  FOR SELECT TO scheduler_service
  USING (
    type = 'trigger.fired'
    OR (
      type NOT LIKE 'policy.%'
      AND type NOT IN (
        'message.received',
        'task.created',
        'task.completed',
        'task.failed',
        'step.model_call',
        'agent.reply',
        'approval.requested',
        'approval.decided',
        'trigger.fired',
        'routine.run.skipped',
        'agent.message',
        'agent.message.dropped',
        'room.wake_capped',
        'room.mention_ignored',
        'room.no_target',
        'room.pause_resumed',
        'agent_wake.event_abandoned',
        'tool.outcome',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected'
      )
    )
  );
