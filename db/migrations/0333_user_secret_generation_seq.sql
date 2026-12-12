-- Owning component: operational-store (runtime schema; additive, idempotent).
-- Refs #127, Refs #123 (F2b), Refs #45. platform-api sends every write of a user secret's host to the
-- model gateway with a generation, and the gateway refuses a write below the generation it stored.
-- 0331 kept the generation in runtime.user_secret_host_generation, written in the same transaction
-- as the secret change. A write whose gateway call timed out rolls that transaction back, and the
-- counter with it; if the database clock had also stepped back, a later revoke could be handed a
-- generation equal to the timed-out write's, and the gateway (which refuses only strictly lower
-- ones) would accept that write when it landed late, bringing a revoked credential back (#127).
-- A sequence is not undone by a rollback, so a number once handed out is never handed out again.
-- platform-api now takes the generation with nextval(runtime.user_secret_generation_seq) under the
-- host's advisory lock (0169); it is one counter for all hosts and users (a generation is only ever
-- compared with the ones of the same host, and only needs to rise).
-- Seed: the sequence starts above every generation that can already be in Vault: the largest value
-- of 0331's counters, and the database clock in microseconds, both plus a day. The day is for a
-- rolling deploy: an instance that still runs the 0331 code keeps handing out clock values until it
-- is replaced, and the sequence must stay above them, or the host would answer every write as stale.
-- MAXVALUE is 2^53 - 1, the largest number the gateway accepts: the sequence raises an error rather
-- than hand out a number above it (about 1.8e15 today, it rises by one per write).
-- Re-applying never lowers the sequence. 0331's table stays (an older instance still writes it
-- during a deploy); nothing reads it any more. It can be dropped by a later migration.
-- The sequence holds no user data. Grants: USAGE for platform_api_secrets only; nothing to PUBLIC.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE SEQUENCE IF NOT EXISTS runtime.user_secret_generation_seq
  AS bigint MINVALUE 1 MAXVALUE 9007199254740991 NO CYCLE;

-- runtime.user_secret_host_generation has FORCE ROW LEVEL SECURITY and the migration session has no
-- app.user_id, so it would see no rows. As in 0021 and 0059, FORCE is lifted only for this read and
-- restored in this same transaction (one transaction per migration file).
ALTER TABLE runtime.user_secret_host_generation NO FORCE ROW LEVEL SECURITY;
SELECT setval(
  'runtime.user_secret_generation_seq',
  GREATEST(
    (SELECT last_value FROM runtime.user_secret_generation_seq),
    COALESCE((SELECT max(generation) FROM runtime.user_secret_host_generation), 0) + 86400000000,
    (extract(epoch FROM clock_timestamp()) * 1000000)::bigint + 86400000000
  )
);
ALTER TABLE runtime.user_secret_host_generation FORCE ROW LEVEL SECURITY;

ALTER SEQUENCE runtime.user_secret_generation_seq OWNER TO runtime_owner;
REVOKE ALL ON SEQUENCE runtime.user_secret_generation_seq FROM PUBLIC;
GRANT USAGE ON SEQUENCE runtime.user_secret_generation_seq TO platform_api_secrets;
