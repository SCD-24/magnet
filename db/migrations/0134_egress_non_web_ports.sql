CREATE OR REPLACE FUNCTION policy.is_egress_key(p_key text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT coalesce(policy.is_exact_host(p_key), false)
    OR CASE
      WHEN p_key ~ '^[^:]+:[1-9][0-9]{0,4}$' THEN
        coalesce(policy.is_exact_host(split_part(p_key, ':', 1)), false)
        AND split_part(p_key, ':', 2)::integer <= 65535
        AND split_part(p_key, ':', 2)::integer NOT IN (80, 443)
      ELSE false
    END
$$;
ALTER FUNCTION policy.is_egress_key(text) OWNER TO policy_owner;

ALTER TABLE policy.destination_allow DROP CONSTRAINT IF EXISTS destination_allow_host_check;
ALTER TABLE policy.destination_allow ADD CONSTRAINT destination_allow_host_check
  CHECK (policy.is_egress_key(host));

ALTER TABLE policy.run_grant DROP CONSTRAINT IF EXISTS run_grant_host_check;
ALTER TABLE policy.run_grant ADD CONSTRAINT run_grant_host_check
  CHECK (host IS NULL OR policy.is_egress_key(host));
