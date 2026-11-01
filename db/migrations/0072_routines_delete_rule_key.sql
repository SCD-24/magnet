-- Owning component: operational-store (schema policy; additive, idempotent).
-- One default routines@*:delete rule per (user, agent), as 0056 does for files@*:delete: the
-- Agent Registry seeds it with ON CONFLICT DO NOTHING, which needs a unique index to conflict
-- on. Duplicates of exactly this shape left by a race before the index are removed first.
DELETE FROM policy.policy_rule r
USING (
  SELECT ctid AS row_id,
         row_number() OVER (PARTITION BY user_id, scope_ref ORDER BY ctid) AS rn
    FROM policy.policy_rule
   WHERE scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
     AND created_from_approval_id IS NULL AND expires_at IS NULL
     AND conditions = '{"tool_ref":"routines@*:delete"}'::jsonb
) d
WHERE r.ctid = d.row_id AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS policy_rule_default_routines_delete_key
  ON policy.policy_rule (user_id, scope_ref)
  WHERE scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND conditions = '{"tool_ref":"routines@*:delete"}'::jsonb;
