# Account erasure: Keycloak session revoke and user delete (design note, #1430)

Status: **design note; only the restore step is built.** No realm change, no client, no code and no
chart change is made by this note. Since then only the Keycloak restore step has been built
(`deploy/backup/reapply-erasures.sh --store keycloak`, see "Backups" below); the session revoke, the
user delete and `identity-admin` are not (checked Dec 25, 2026). Base: main `79a5a88e`. It covers the two Keycloak calls the erasure plan needs: the
**session revoke** when a request is filed (slice 2, part 6) and the **user delete** at the end of
the erasure (slice 3, stage `identity_pending`). Both are made by one small service,
`identity-admin`, which is the **only** holder of the Keycloak admin secret (infosec M1/F1 on
#1471: not the erasure worker, not agent-runtime, not platform-api). Worker design:
[account-erasure-worker.md](account-erasure-worker.md) §7. Background: the infosec design for the E2 slice 2 erasure stages
(§2 and §3.2 stage 7; not part of this repository), and `docs/architecture/account-erasure.md` ("Not in this slice": session revoke
is not wired). "Verified" means read in the tree at `79a5a88e`; nothing was run and no Keycloak was
started.

## 1. What the revoke is for, and what it is not

- **The gate is the control, the revoke is hygiene.** Since part 2 (0314) Platform API answers
  `erasure_pending` on every request, for every token, from the database. Policy Guard, Event
  Ingestion and the scheduler refuse as well. A Keycloak session that stays alive can therefore do
  nothing but read and cancel the request (and cancelling needs a fresh step-up, which asks
  Keycloak).
- **What the revoke adds:** the user's browser sessions and refresh tokens stop working, so a stolen
  refresh token cannot mint new access tokens, and a shared device is logged out. It does **not**
  invalidate an access token already issued: the services validate the JWT against the JWKS and
  nothing in the tree asks Keycloak per request (read in `route-auth.ts` and `stream-auth.ts` only).
  Such a token lives for the realm's access token lifespan. The realm import does not set it
  (`infra/keycloak/magnet-realm.json` has no `accessTokenLifespan`), so it is Keycloak's default
  (5 minutes); an operator's live realm may differ (not verified).
- **Re-login stays possible on purpose** (decision D2): the user must be able to log in, pass a
  step-up and cancel. So the revoke does **not** disable the user (`enabled=false`). Disabling
  happens only at the end, by deletion.

## 2. The call

`POST {KC}/admin/realms/{realm}/users/{kcId}/logout` (Keycloak admin REST, 204 on success). It
removes the user's sessions. Whether it also removes **offline** sessions is not verified here. The
`magnet-web` client's default scopes in the realm file do not include `offline_access`, so offline
tokens are not expected, but the PR must check this against the running Keycloak (the pinned image
is `quay.io/keycloak/keycloak:26.8.2`).

- `kcId` is `registry."user".oidc_subject`. Refuse the call (outcome code `issuer_mismatch`) when
  `oidc_issuer` is not the configured realm's issuer: the subject of another issuer is not a
  Keycloak id and must never go into an admin URL. The id is also checked against the UUID pattern
  before it is placed in the path, so no `/`, `..` or `?` can be injected.
- **Trigger and retry.** `identity-admin` polls `registry.erasure_identity_work()`, which lists
  requests that are `pending` or `running` and have no `kc_revoked_at` yet (action `revoke`). It
  does **not** subscribe to `account.erasure_requested`, and it never takes a subject from an
  event payload. It reads the subject through the definer `registry.erasure_identity_subject
  (request_id, action)` (below), calls Keycloak, then `registry.erasure_identity_revoked
  (request_id)`. A failure is logged by outcome code and retried on the next poll. It never rolls
  the request back. The call is idempotent (a logout of a user with no sessions is a 204); a 404
  (user already gone) is success.
- **Logs:** the outcome code (`ok`, `not_found`, `issuer_mismatch`, `unauthorized`, `unavailable`)
  and nothing else: no user id, no subject, no URL (R9).

## 3. The identity that makes the call

Today the realm has one client, `magnet-web` (public, `serviceAccountsEnabled: false`), and the only
admin credential is the Keycloak bootstrap admin in the `magnet-keycloak-admin` Secret, used by the
realm-security hook Job. **Neither may be used by a service.** The bootstrap admin password is the
master realm.

Proposed (not done here):

- A new confidential client `magnet-account-admin` in the `magnet` realm: service account only
  (`serviceAccountsEnabled: true`; standard flow, implicit flow and direct grants off; client
  authentication on). Its service account gets only `manage-users` of `realm-management`: never
  `realm-admin`, `manage-realm`, `manage-clients` or `impersonation`.
  - `manage-users` can also reset passwords and credentials, and disable or delete any user. That
    is **more power than the revoke needs**. A narrower grant may exist through Keycloak's
    fine-grained admin permissions, but its scope names for 26.8.2 are **not verified**.
    Recommendation: start with `manage-users`, record it as an accepted risk, revisit later.
  - If the secret leaks, an attacker can log out, reset the password of or delete any user of the
    realm. That is account takeover, so the secret is handled like the Keycloak admin password
    (`existingSecret`, never in the `.env` of other services, rotated by recreating the client
    secret). The isolation above is the condition under which `manage-users` is acceptable. Whether
    the fine-grained admin permissions (v2) of 26.8.2 can narrow it to logout and delete is **open**
    (K3), not accepted.
- **Who holds it (K1, closed).** Only `identity-admin`: a small service with **no Vault role, no
  data-table grant, no other gRPC client and no inbound port**. Its DB role `account_identity_job`
  has EXECUTE on four definer functions and nothing else:
  `erasure_identity_work()`, `erasure_identity_subject(request_id, action)`,
  `erasure_identity_revoked(request_id)` and `erasure_identity_deleted(request_id)`.
  `erasure_identity_subject` returns `(issuer, subject)` **only** for a request that is `pending`
  or `running` (action `revoke`) or at `stage = 'identity_pending'` (action `delete`, from
  `registry.erasure_identity_ref`, because the user row is gone by then), and nothing for `done`,
  `cancelled` or any other request.
  - **Not agent-runtime.** It handles LLM and agent traffic: the worst place for a realm-wide
    user-admin secret.
  - **Not the Vault worker.** One compromised pod must not be able to both take over any account
    through `manage-users` and destroy every user's Vault keys. The worker holds no Keycloak
    credential and no `manage-users`.
  - **Not platform-api** (as the first revision of this note proposed): it faces the internet
    and already holds the request-side gate.
  - Infra tests: no other pod spec mounts or references the Secret `magnet-account-admin`
    (volumes, `env`, `envFrom`, projected), over every rendered workload. A NetworkPolicy cannot
    filter by URL path, so it cannot restrict who reaches `/admin/realms/...` on the shared HTTP
    port (infosec G3); the credential is the control (see §4).
- **Token.** Client-credentials grant against the realm's token endpoint, cached until 30 s before
  expiry, in memory only. An answer other than 200 is `unauthorized` and is retried with backoff,
  never in a tight loop.

## 4. Four places the new client touches

Each is a reason this is a design note and not a small PR.

1. **`infra/keycloak-upgrade/apply-realm-security.sh --check-redirects`** exits 5 for any client
   other than Keycloak's built-ins and `magnet-web`, unless its id is in `MAGNET_ALLOW_CLIENTS`
   (G3). The new client must be added to the default allow-list: the script, its byte-identical
   copy under `deploy/helm/magnet/files/keycloak/`, and their tests. Otherwise every upgrade fails.
2. **Existing installs.** `--import-realm` skips a realm that already exists, so editing
   `infra/keycloak/magnet-realm.json` helps a fresh install only. An existing install needs an
   idempotent hook step like the realm-security Job: create the client when missing, set its
   service-account roles, and never change a client that exists with other settings without
   failing loudly. The secret is generated outside the realm file (the file is committed).
3. **Network.** The admin REST API is hidden from the public by the ingress (#930; `/auth/admin` is
   in `BLOCKED` in `infra/helm-ingress-keycloak.test.ts`), so the call goes to the in-cluster
   Service, not the public URL. The Keycloak NetworkPolicy (`networkpolicy-keycloak.yaml`) admits
   only listed callers. Today `allowedServices` lists `agent-runtime`, `agent-worker`,
   `task-scheduler` and `policy-guard` for OIDC discovery on the HTTP port, and with `keycloakTls`
   the https port 8443 is open to the hook Job only. `identity-admin` must be added there. On the
   HTTP port the admin path is already reachable at network level by every listed service, because
   a NetworkPolicy cannot filter by URL path (infosec G3); only the credential protects it. Only
   with `keycloakTls.enabled` is admitting `identity-admin` to port 8443 a real restriction.
   Optional hardening: require `keycloakTls` or a separate admin port when `identity-admin` is
   enabled, which would make the network claim true. Compose needs the same reachability on its
   internal network.
4. **TLS.** With `keycloakTls.enabled` the caller needs the Keycloak CA (the `KC_CA_FILE` pattern of
   the hook). A caller that switches verification off is refused in review.

## 5. The user delete (slice 3, stage `identity`)

- `DELETE /admin/realms/{realm}/users/{kcId}`, made by `identity-admin` when the request is at
  `stage = 'identity_pending'`; 204 or 404 is success. It runs **after** Postgres and Vault are
  clean (the worker hands over only from `vault_verified`): deleting the identity first would leave
  a user who can no longer prove who they are while data still exists.
- The Keycloak id comes from `registry.erasure_identity_ref`, copied at the first claim, because
  the worker's stage `user_row` deletes `registry."user"` earlier (infosec B2). In that same
  transaction it writes `registry.erased_identity(issuer, sha256(subject), erased_at, request_id)`;
  `ensure_user` refuses that pair (status `erased`, fail closed) until an operator clears it. A
  federated user (the realm file has no identity providers) or a Keycloak user that survives a
  failed delete would otherwise log in and get a fresh, empty account (A3).
- **Verify:** `GET /admin/realms/{realm}/users/{kcId}` answers 404, else the stage stays open.
  Only then does `erasure_identity_deleted` set `stage = 'identity_done'`; the worker's
  `erasure_finish` still checks the rest (it is the only way to `done`).
- **What the delete leaves.** It removes the user's credentials, attributes, sessions and
  consents. Keycloak's **login events and admin events** are not touched and may hold the user's
  id, IP address and username. The realm file sets neither `eventsEnabled` nor `adminEventsEnabled`
  (off by default), so a default install stores none, but an operator may have turned them on. The
  privacy text (E4) must say that erasure does not clear Keycloak's own event store.
- **Backups.** Keycloak's database is backed up separately from Magnet's. The rule "completed
  erasures are re-applied before traffic after a restore" (D4) needs a step for Keycloak too. The
  stored hash cannot find the Keycloak user; for Keycloak the subject is the user id, so the
  restore step can iterate the restored Keycloak users, hash each id and delete the matches.
  Open decision K2: that, or keep the plain `kcId` (an id that points at nothing once the user is
  gone). First step built (#179): `deploy/backup/reapply-erasures.sh --store keycloak` does the
  iterate-hash-delete variant, so K2 is not needed for it; the ledger must hold `sha256(kcId text)`.

## 6. Tests the PR must have

1. Revoke against a mock Keycloak: called once with the exact path and a bearer token from the
   client-credentials grant; 204 and 404 → ok; 401 → `unauthorized`, retried later; 5xx and
   timeout → `unavailable`, request intact.
2. A subject that is not a UUID, or an issuer other than the configured realm → no HTTP call.
3. The log line and the error text contain no subject, no kcId and no URL.
4. Token cache: an expired token is refreshed once; a refresh failure is not a tight loop.
5. Realm hook (existing installs): creates the client when missing; fails on a client that exists
   with other settings; never prints the secret.
6. `apply-realm-security.sh --check-redirects`: the new client id passes by default; any other
   unknown client still exits 5. The Helm and script copies stay byte-identical.
7. The service account has exactly `manage-users` (`realm-admin`, `manage-realm` and
   `impersonation` fail the test).
8. NetworkPolicy render: `identity-admin` is admitted on the configured port; no other pod gains
   a port it did not have (not a claim about the admin path, see §3 item 3).
9. Delete: 404 is success; a 5xx keeps the stage open; `ensure_user` refuses the erased pair
   (slice 3, DB test).
10. Secret isolation: the erasure worker, agent-runtime and platform-api pod specs mount no
    Keycloak client secret.
11. `erasure_identity_subject` returns a subject only for `pending`/`running` (revoke) or
    `identity_pending` (delete), never for `done`, `cancelled` or a request id of another user;
    `account_identity_job` has no table privilege.

## 7. Open decisions

- **K1 (closed).** The secret lives in `identity-admin`, neither in agent-runtime, nor in the
  Vault worker, nor in platform-api.
- **K2.** The Keycloak restore rule (§5).
- **K3.** `manage-users` under the isolation above, or fine-grained permissions after checking them
  on 26.8.2. Open, not accepted.
- **K4.** A shorter realm access token lifespan, to shrink the window in §1. That changes every
  user's sessions and is out of scope here.

## Not verified

- Nothing was run and no Keycloak was started. The endpoints, the 204 and 404 behaviour, offline
  sessions and the default access token lifespan are from Keycloak's documentation and memory, not
  checked against 26.8.2.
- Fine-grained admin permissions (K3).
- Whether any service already calls Keycloak's admin API: a grep for `admin/realms` found only
  docs, release notes and the ingress test.
- That every installed realm has the shape of `infra/keycloak/magnet-realm.json` (an operator may
  have added clients, identity providers or events).
- The Compose network path from the caller to Keycloak.
