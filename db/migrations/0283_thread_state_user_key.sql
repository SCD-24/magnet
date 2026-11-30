-- Owning component: operational-store (runtime.thread_state key; idempotent).
-- runtime.thread_state (0273) was keyed by thread_id alone. A thread id is chosen by the client,
-- so a user who learned another user's thread id could insert their own row for it first, and the
-- owner's own insert (ON CONFLICT (thread_id) DO NOTHING) then hit a conflict row row-level
-- security hides from them: they could never set a title, archive status or goal on the thread,
-- and a compaction summary of it was dropped. No data crossed tenants; it was a denial of service
-- on one thread's metadata.
-- The key is now (user_id, thread_id): a thread id is unique per user, so the same id in two
-- users' rows no longer conflicts. The two writers' ON CONFLICT clauses (platform-api
-- thread-store.ts, agent-runtime thread-compact-record.ts) name the new key.
-- UNIQUE (thread_id, user_id) from 0273 stays: it is the index the readers' lookups by thread_id
-- alone use (row-level security adds user_id), and no foreign key depends on it.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'runtime.thread_state'::regclass AND conname = 'thread_state_pkey'
      AND pg_get_constraintdef(oid) = 'PRIMARY KEY (thread_id)'
  ) THEN
    ALTER TABLE runtime.thread_state DROP CONSTRAINT thread_state_pkey;
    ALTER TABLE runtime.thread_state ADD CONSTRAINT thread_state_pkey PRIMARY KEY (user_id, thread_id);
  END IF;
END
$$;
