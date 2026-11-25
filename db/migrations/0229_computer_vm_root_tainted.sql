-- Owning component: computer-runtime (additive, idempotent; the Policy Guard may read the column).
-- Refs #900 (Part A, sticky root taint). A VM is tainted once a root command (`exec_root`) has run
-- on it. The taint is cleared only when the VM cold-boots on a fresh system disk (a Reset, then the
-- boot). The Guard's CheckAgentPlacement answers attached_secrets = false on a shared VM while the
-- flag is set, so turning root off does not bring back agent-scoped secrets next to what root left
-- in the guest.
ALTER TABLE computer.vm ADD COLUMN IF NOT EXISTS root_tainted boolean NOT NULL DEFAULT false;

-- Backfill: the best that can be done for VMs whose user has root on today (a non-isolated agent with
-- root enabled). A VM where root was on earlier and is off now cannot be detected. Re-running it
-- only sets the flag again for a VM that is still in that state.
UPDATE computer.vm v
   SET root_tainted = true
 WHERE v.kind = 'shared'
   AND NOT v.root_tainted
   AND EXISTS (SELECT 1 FROM computer.agent_settings s
                WHERE s.user_id = v.user_id AND NOT s.isolated AND s.root_enabled);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT SELECT (root_tainted) ON computer.vm TO policy_owner;
  END IF;
END
$$;
