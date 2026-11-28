-- Owning component: operational-store (setup skill cap; additive, idempotent).
-- Raises the cap on runtime.user_setup.skills from 32 to 48. The number mirrors SETUP_SKILLS_MAX in
-- packages/api-contract/src/setups.ts; Platform API refuses a larger setup before it inserts.
-- The check is the one 0176 declared inline, which Postgres names user_setup_skills_check. It is
-- replaced by name, so it applies on a fresh and on an existing database. A rerun is a no-op.
ALTER TABLE runtime.user_setup DROP CONSTRAINT IF EXISTS user_setup_skills_check;
ALTER TABLE runtime.user_setup ADD CONSTRAINT user_setup_skills_check CHECK (cardinality(skills) <= 48);
