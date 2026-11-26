# Release notes

Upgrade-time changes for operators, newest first. Each entry says who is affected and what to do.
There are no tagged releases yet, so entries are keyed by the change that introduced them.

## Compose: per-service Vault tokens (#970) and retiring the shared token (#819)

**Who:** Compose installs (`docker compose`, `pnpm infra:up`, `pnpm dev:all`). Helm is not affected: it already
reads one Vault token per service from `magnet/<svc>/vault`.

**Breaking since #970:** `vault-init` and the three Vault clients require `VAULT_MODEL_GATEWAY_TOKEN`,
`VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN`. With an older `.env`, `docker compose up` stops with
`set in .env` before anything changes.

**New, opt-in:** `VAULT_REVOKE_SHARED_TOKEN`. Empty (the default) keeps the deprecated shared
`VAULT_DEV_ROOT_TOKEN` token, exactly as #970 left it. That token has the `magnet-services` policy: read, write and
delete on every user's secrets. No service in this repo uses it, but it stays valid until you retire it.

### Order of steps

1. **Set the three per-service tokens first.** In the host `.env`, give `VAULT_MODEL_GATEWAY_TOKEN`,
   `VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN` three new random values (for example
   `openssl rand -hex 32` each), all different from each other and from `VAULT_DEV_ROOT_TOKEN`. Keep
   `VAULT_DEV_ROOT_TOKEN` as it is.
2. Run `docker compose up -d` with current images (or `pnpm infra:up`). `vault-init` creates the three tokens.
   Check that model-gateway, oauth-broker and egress-proxy run and use Vault (save an LLM key; make one credentialed
   egress request).
3. Make sure nothing else still uses `VAULT_DEV_ROOT_TOKEN`: an older service image, a script, a host process started
   by hand with `VAULT_TOKEN` set to it. A top-level `VAULT_TOKEN` in `.env` is only for such hand-started
   processes: set it to that service's own token.
4. **Then retire the shared token:** set `VAULT_REVOKE_SHARED_TOKEN=1` and run `docker compose up -d vault-init`
   (or a full `up`). `vault-init` makes sure the three tokens exist, then revokes the shared one and writes the
   marker `shared-token-revoked` on the `vault-init-data` volume. After that it never creates the shared token
   again, even if you unset the variable. `VAULT_DEV_ROOT_TOKEN` must stay set (any value) until the release that
   removes it.

**If something breaks after step 4:** whatever still used the old token gets 403 from Vault. Point it at its own
token. To bring the shared token back (not recommended), delete the marker from the `vault-init-data` volume and
run `up` with `VAULT_REVOKE_SHARED_TOKEN` empty. `docker compose down -v` also resets it, together with every
stored secret.

**dev:all smoke (CI):** the generated throw-away `.env` sets `VAULT_REVOKE_SHARED_TOKEN=1` and no longer maps
`VAULT_TOKEN` to the shared token.

## Upgrade from 5976c877 (#939) to 0a9c2169 (#956): Temporal payload key, Keycloak master realm, Helm checks

Covers the 11 commits `5976c877..0a9c2169` (PRs #940, #941, #944, #945, #947, #949, #950, #951, #953, #954, #956).
There are no database migrations in this range. #941, #949, #950, #953, #954 and #956 need no operator action
(docs, the question card in the chat UI, tests, CI).

**Breaking:** `agent-runtime`, `agent-worker` and `task-scheduler` need `TEMPORAL_PAYLOAD_KEY` (#947). With
`NODE_ENV=production` (Helm overlays, Compose production mode) they refuse to start without it, and every
environment refuses a malformed one. A pod or container that runs without it fails closed, never plaintext.

### Before you start

1. **Generate the key once**: `k1:$(openssl rand -base64 32)`. Format `<keyId>:<base64 of 32 bytes>`; the id is 1-64
   characters of `A-Z a-z 0-9 . _ -`. One value is shared by the three services. Do not print it into logs or tickets.
2. **Back it up with the Temporal database backup, and keep it permanently.** Without it encrypted history and
   in-flight workflows cannot be read. This version holds one key: do not replace it while workflows are running
   (rotation is a follow-up).
3. **Stop running tasks.** A new pod writes ciphertext that a pod without the codec cannot read, so during a rolling
   update workflows and activities fail until all three services run the new version. Drain first: no running tasks.
4. **Helm only, before `helm upgrade`:**
   - Write the key to Vault path `magnet/temporal/payload-codec`, key `key` (mount `secret`, as `deploy/ci/seed-vault.sh`
     does). The ExternalSecret does not sync without it and the pods do not start.
   - Render first: `helm template` with your overlays now fails on (a) a `from` list item with none of `podSelector`,
     `namespaceSelector`, `ipBlock` (for example `from: [{}]`) in `extraIngress` / `extraInternalIngress` (#944);
     (b) `OIDC_ISSUER`, `OIDC_DISCOVERY_URL` or `OIDC_JWKS_URL` under `secretEnv` with `NODE_ENV=production`, unless
     `OIDC_ALLOW_INSECURE_HTTP: "1"` is set (#944 / #918; move the URL to `env`). `podSelector: {}` and
     `namespaceSelector: {}` stay valid.
   - Keycloak: make sure the `magnet-keycloak-admin` Secret holds the **current** admin credential (see lockout below).
5. **Compose only:** set `TEMPORAL_PAYLOAD_KEY=<key>` in the host `.env`. Production mode passes
   `${TEMPORAL_PAYLOAD_KEY:-}`, so an empty value stops the three services.

### Order of steps

1. Back up Postgres and the Temporal database. Record the running commit/image tags (rollback).
2. Stop or drain running tasks (check 3 above).
3. Create the key (Vault, or host `.env` for Compose). Fix any Helm values from check 4.
4. Deploy 0a9c2169: `helm upgrade ... ` with your usual overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`.
5. Helm: the `keycloak-realm-security` post-upgrade Job now hardens the `master` realm too (#940), see below.
   Compose: the `keycloak-realm-security` service does the same.
6. Run the smoke checklist.

### Keycloak master realm (#940)

The realm-security hook now applies lockout (5 failures, temporary, up to 15 minutes, never permanent) and the password
policy (`length(12) and notUsername and notEmail`) to `master` as well as `magnet`. It reads both realms before changing
either: a stricter or unreadable realm (exit 3 / 4) changes neither and fails the Job (and so the upgrade).

- The password policy only applies to passwords set later; an existing short admin password stays valid until changed.
- **Lockout caveat:** the Job retries exit 1 (not ready, wrong credential) for about 10 minutes (Compose: 5). With a
  stale `magnet-keycloak-admin` Secret the retries are failed master logins, which lock the admin out for up to 15
  minutes, and a later upgrade keeps it locked. Fix the Secret first. A lock can outlast the retry window, so with a
  correct Secret the Job can still fail: wait for the lock to end (or clear it in the admin console: Users, the admin
  user) and re-run `helm upgrade` (Compose: `up` again). The Job cannot yet tell a lockout from "not ready" (open on #933).
- Exit 3: re-run by hand with `--force` or `KC_ALLOW_WEAKER=1` only if weakening is intended. Failed Job logs:
  `kubectl logs job/<release>-keycloak-realm-security -n <namespace>`.

### Behaviour changes users will notice

- **Step-up (#945):** turning on the agent override, an all-agent allowlist entry, an allowed bundle (or adding a host to
  an allowed bundle), and the computer root needs a fresh WebAuthn step-up (`acr=stepup`, `auth_time` at most 300 s old).
  Turning off, one-agent allowlist entries and size/placement edits stay free. Existing overrides, allowlist rows, bundles
  and `root_enabled=true` are not revoked. Deploy web-app together with platform-api and policy-guard: the web-app handles
  the 403 `step_up_required`.
- **Routines (#951):** an unattended (routine-triggered) run may now `resume` a routine. An unattended `create` is
  not refused any more but asks a human (approval card, 24 h approval TTL; the task waits and fails if nobody answers;
  a proactive task is blocked, never asked); the approval cannot become a standing rule. Routine `delete` is still refused
  unattended. Attended create is unchanged.

### Rollback

- Not covered by a tested procedure in the repo; the points below follow from the codec docs.
- Keep `TEMPORAL_PAYLOAD_KEY` (Vault path / host `.env`) even when rolling back: history written after the upgrade is
  ciphertext. Services from before #947 cannot read it, so a rollback to 5976c877 is only clean if nothing ran, or
  nothing that must still be read ran, after the upgrade (or if you restore the pre-upgrade Temporal database backup,
  losing what came after). Plaintext written before the upgrade stays readable by the new version.
- Drain tasks before rolling back too. `helm rollback` / redeploying the old tag does not undo the master-realm lockout and
  password policy (they are realm settings): they stay on unless you change them in Keycloak.
- The step-up and routine changes need no data rollback (no migration, nothing revoked).

### Post-deploy smoke checklist

- [ ] `agent-runtime`, `agent-worker`, `task-scheduler` are up with 0 restarts; logs show no `TEMPORAL_PAYLOAD_KEY` error
      (and the log/env never shows the value).
- [ ] `platform-api`, `event-ingestion`, `policy-guard` are up (no https-required OIDC error).
- [ ] Start a task: it runs to completion. In the Temporal UI or database the new workflow's payloads show
      `binary/encrypted`, not task text.
- [ ] `GET /admin/realms/master` and `GET /admin/realms/magnet` show `bruteForceProtected: true`; the
      `keycloak-realm-security` Job/service completed; the admin login still works.
- [ ] Turning on the agent override / computer root asks for WebAuthn; turning them off does not.
- [ ] A routine-triggered run can resume a routine; an unattended create shows an approval card.
- [ ] The web UI loads and a question card (#949/#956) renders in chat.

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
