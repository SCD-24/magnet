SET LOCAL lock_timeout = '5s';

CREATE SEQUENCE IF NOT EXISTS runtime.user_secret_generation_seq
  AS bigint MINVALUE 1 MAXVALUE 9007199254740991 NO CYCLE;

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
