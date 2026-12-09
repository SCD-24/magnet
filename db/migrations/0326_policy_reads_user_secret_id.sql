-- Owning component: policy-engine (Policy Guard opens secret windows against one user secret).
-- Refs #45 (P6, infosec F2). A secret window (0324) names its secret by `runtime.user_secret.id`, and
-- the Guard finds that id from the secret's name when it opens a window and when it lists the open
-- ones. 0321 granted the Guard the columns it needs to decide a send but not `id`, so a join or a
-- subselect on it was refused. This grants `SELECT (id)` and nothing else: no value is stored in this
-- table, the Guard still cannot write it, and `tenant_isolation` still bounds every read to the
-- user the Guard sets in `app.user_id`. Additive and idempotent. 0322 stays reserved for P10.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT (id) ON runtime.user_secret TO policy_owner;
  END IF;
END
$$;
