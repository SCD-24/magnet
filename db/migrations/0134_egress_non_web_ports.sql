-- Owning component: policy-engine (destination gate storage; additive, idempotent).
-- The egress key of a destination: the exact host for ports 80 and 443 (and an unspecified port),
-- and `host:port` for any other port, so an allowlist row or run grant for a bare host never covers
-- a non-web port.
-- 1. policy.is_egress_key: an exact host by policy.is_exact_host, or `<exact host>:<port>` with the
--    port written in decimal without leading zeros, 1-65535, and neither 80 nor 443 (those are the
--    bare host). policy.is_exact_host is unchanged, so a request's host field still refuses ':'.
-- 2. The host CHECKs of policy.destination_allow and policy.run_grant (0093) use it. Every value
--    they accepted is still accepted. Bundles stay lists of exact hosts. A rerun is a no-op.

-- 1. Key definition.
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

-- 2. Host checks.
ALTER TABLE policy.destination_allow DROP CONSTRAINT IF EXISTS destination_allow_host_check;
ALTER TABLE policy.destination_allow ADD CONSTRAINT destination_allow_host_check
  CHECK (policy.is_egress_key(host));

ALTER TABLE policy.run_grant DROP CONSTRAINT IF EXISTS run_grant_host_check;
ALTER TABLE policy.run_grant ADD CONSTRAINT run_grant_host_check
  CHECK (host IS NULL OR policy.is_egress_key(host));
