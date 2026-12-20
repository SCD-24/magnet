ALTER TABLE runtime.user_setup DROP CONSTRAINT IF EXISTS user_setup_skills_check;
ALTER TABLE runtime.user_setup ADD CONSTRAINT user_setup_skills_check CHECK (cardinality(skills) <= 48);
