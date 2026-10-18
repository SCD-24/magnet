-- Owning component: operational-store (live-view state shared by platform-api replicas; additive,
-- idempotent). Issue #194.
-- Which open viewer (tab) took the input lock. Two tabs of the same user can both watch one
-- desktop; only the one that took over may send input, the other stays view-only. Platform API
-- sets it when a take_over succeeds and clears it on hand_back; a stream reads it to decide
-- whether to forward its viewer's input. Written by the existing platform_api_computer role
-- (table-level grants from 0041 already cover the column); no new role or grant.
ALTER TABLE computer.view_session
  ADD COLUMN IF NOT EXISTS holds_input boolean NOT NULL DEFAULT false;
