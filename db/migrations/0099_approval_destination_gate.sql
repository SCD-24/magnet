-- Owning component: policy-engine (destination-gate mark; additive, idempotent).
-- policy.approval records whether the destination gate asked for the approval: true when the ask's
-- stage is destination_gate or the egress proxy raised the card (RaiseEgressApproval), false for
-- every other approval. The web app shows the destination card only on marked rows. It is display
-- data: no decision reads it, and it is kept out of the action hash. Approvals from before this
-- migration read false (unmarked), and with the gate off the Guard never sets it. The readers keep
-- the column grants of 0015, so platform_api_reader is granted the new column on its own (as for
-- 0098); nothing else is widened.
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS destination_gate boolean NOT NULL DEFAULT false;
GRANT SELECT (destination_gate) ON policy.approval TO platform_api_reader;
