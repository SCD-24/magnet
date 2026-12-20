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
