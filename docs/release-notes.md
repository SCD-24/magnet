# Release notes

Upgrade-time changes for operators, newest first. Each entry says who is affected and what to do.
There are no tagged releases yet, so entries are keyed by the change that introduced them.

## OIDC discovery and keys must be https in production (#905, PR #915, commit 5750e30c)

**Breaking for Compose production installs and for Helm installs with `NODE_ENV=production`.**

With `NODE_ENV=production`, `platform-api`, `event-ingestion` and `policy-guard` now refuse to start when
`OIDC_ISSUER`, `OIDC_DISCOVERY_URL` or `OIDC_JWKS_URL` is not `https://`. They fetch discovery and signing
keys from these URLs, and a plain-HTTP response can be spoofed from inside the network.

### Compose (`--env-file deploy/compose/production.env`)

The Compose defaults are plain HTTP (`http://localhost:8080/realms/magnet`, `http://keycloak:8080/...`), so an
existing production-mode install **fails to start those three services after upgrading** until you do one of:

1. Recommended: put a TLS proxy in front of Keycloak and set https URLs in the host `.env`:

   ```
   KC_HOSTNAME=https://sso.example.com
   OIDC_ISSUER=https://sso.example.com/realms/magnet
   OIDC_DISCOVERY_URL=https://sso.example.com/realms/magnet
   OIDC_JWKS_URL=https://sso.example.com/realms/magnet/protocol/openid-connect/certs
   ```

2. Accept plaintext on this host on purpose: set `OIDC_ALLOW_INSECURE_HTTP=1` in the host `.env`. Only the exact
   value `1` counts. Do not use this for internet-facing hosts.

Check after `docker compose ... up -d`: `docker compose logs platform-api event-ingestion policy-guard` shows no
https-required startup error and the services stay up.

### Helm

- Overlays that set `NODE_ENV=production` (`values-saas.yaml`, `values-selfhost.yaml`) now fail `helm template` /
  `helm upgrade` with a message naming the service and the rendered URL when the issuer is not https.
- The issuer is `keycloak.externalUrl` + `/realms/magnet`, else `<scheme>://<ingress.host>/auth/realms/magnet`
  (https needs `ingress.tls.enabled=true`), else the in-cluster `http://keycloak-http/...`, which is refused.
  A self-host install without an ingress host must set `keycloak.externalUrl` to an https URL, for example
  `--set keycloak.externalUrl=https://sso.example.com/auth`.
- To accept plaintext on purpose, set `services.<name>.env.OIDC_ALLOW_INSECURE_HTTP: "1"` on each of the three
  services.
- Default values and the kind CI values do not set `NODE_ENV=production` and are unchanged.

### Not covered by this change

- Keycloak itself still serves plain HTTP inside the cluster/Compose network, the realm-security hook Job still
  uses `http://keycloak-http/auth`, and the chart ships no default-deny NetworkPolicy in front of Keycloak.
- The Helm render-time check does not see an `OIDC_ISSUER` supplied through `secretEnv`; the service still
  refuses it at startup.

Details: [Helm README](../deploy/helm/magnet/README.md#oidc-issuer-must-be-https-in-production-905),
`deploy/compose/production.env`, `.env.example`.
