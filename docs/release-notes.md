# Release notes

Upgrade-time changes for operators, newest first. Each entry says who is affected and what to do.
There are no tagged releases yet, so entries are keyed by the change that introduced them.

## Upgrade from 0a9c2169 (#956) to 87c169fc (#1009): migrations 0233-0243, Vault tokens, network policy

**Who:** everyone who runs a build from `0a9c2169` or older and moves to `87c169fc`. This covers the commits
`0a9c2169..87c169fc` on `main`. If you upgrade from before `5976c877`, do the
[earlier entry](#upgrade-from-5976c877-939-to-0a9c2169-956-temporal-payload-key-keycloak-master-realm-helm-checks)
first (or in the same step) and read both.

What needs an operator in this range:

| Change | Affects | Action |
| --- | --- | --- |
| 13 new migrations, `0233`-`0243` (#957, #967, #968, #978, #979, #996, #997, #1005, #1008) | every install | Run them before the new services start (below). |
| `TEMPORAL_PAYLOAD_KEY` (#947, in the previous entry) | `agent-runtime`, `agent-worker`, `task-scheduler` | Still required. Not new here, but a host that skipped the previous entry must set it now. |
| Per-service Vault tokens in `.env` (#970, #976) | Compose | **Breaking:** three new required variables. See the [Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). |
| Per-service Vault policies (#993) | Helm | Opt-in, default off. Nothing renders until you set `vaultPolicies.enabled=true`. |
| `realmSecurity.keycloakUrl` (#969) | Helm | Optional. The default (empty) keeps `http://keycloak-http/auth`: no change. |
| NetworkPolicy enforcement on EKS (#962) and GKE (#1001) | Helm on EKS or GKE, applied with `infra/tofu/providers/aws` or `gcp` | **Staging first**, see below. |
| `ask_user` tool (#996, #1009) | agents | New first-party tool, seeded by `0241_ask_user_tool`. Nobody gets it until you grant it to an agent. It is refused in unattended runs. |
| Question events, option-question cards, rail sections, Usage page (#957, #975, #971, #973, #992, #994, #1002, #965 and friends) | web-app, agent-runtime, agent-worker | No action beyond the migrations and a full deploy of all services. |

### Before you start

1. **Stop running tasks, then deploy.** Do not roll this out over live work. #971 and #973 change the
   `agent-runtime` task workflow: a step can now end in `awaiting_question`, the workflow has a new
   `questionAnswered` signal and a wait with a deadline, and a new subscriber and a new event writer
   (`question.expired`) run in the service. Let running tasks finish or cancel them and check that none is
   `running` or waiting, deploy, and only then start new tasks. A task that is mid-flight while the pods
   roll can see old and new workflow code. Not verified: replay of a history recorded by the old code against
   the new workflow code (the new code adds no `patched()` marker). Draining is the safe route and costs
   nothing.
2. **Back up Postgres and the Temporal database**, and record the running tags (rollback).
3. **Compose:** add the three Vault tokens to the host `.env` before `docker compose up`, see
   [the Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). Without
   `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN`, `up` stops with
   `set in .env` and changes nothing. `VAULT_DEV_ROOT_TOKEN` stays set (the deprecated shared token);
   `VAULT_REVOKE_SHARED_TOKEN` stays empty until you have checked that nothing else uses it.
4. **Helm:** each of `model-gateway`, `oauth-broker` and `egress-proxy` already reads its own token from
   `magnet/<svc>/vault`; the chart has never said which policy sits behind it. #993 adds the three policies
   (`deploy/helm/magnet/files/vault-policies/*.hcl`, identical to `infra/vault/policies/*.hcl`).
   Set `vaultPolicies.enabled=true` to render them in the ConfigMap `<release>-vault-policies`; loading them
   into Vault and issuing each token with only its own policy is still your job. The command is in the
   [Helm README](../deploy/helm/magnet/README.md#per-service-vault-tokens-819). The render fails when two
   services read one Vault path and key. If your tokens today carry a wider policy, nothing changes until you
   reissue them and revoke the old ones: `infra/vault/helm-issue-tokens.sh issue`, restart, then
   `revoke-previous` ([entry](#helm-retiring-a-shared-vault-token-819)).
5. **EKS or GKE, tofu:** read "EKS and GKE network policy" below before you `tofu apply`.

### Database migrations 0233-0243

`migrate` (Compose one-shot, Helm pre-install/upgrade hook Job) applies the pending files in lexical order,
one transaction each, so the new services must not start before it ends. Compose and Helm already order it
that way. All are additive and idempotent; none drops a column or table.

- Files: `0233_question_events_indexes`, `0234_thread_event_ids_questions`, `0235_question_answered_event`,
  `0236_question_types_explicit`, `0237_question_asked_once_idx`, `0238_agent_worker_question_asked`,
  `0239_agent_worker_question_source_owner`, `0239_routine_paused_by`, `0240_runtime_reads_question_answered`,
  `0241_ask_user_tool`, `0241_runtime_appends_question_expired`, `0242_question_open_count`,
  `0243_follow_up_ensure_paused_by`.
- **Two files start with `0239` and two with `0241`.** Both are fine: the migrator sorts by file name and
  records the whole name, so a shared number is no error. A migration run that reports 13 applied
  files from a `0a9c2169` database is the expected result (the Helm hook log and `applied N migration(s)` in
  the Compose `migrate` log).
- **Locks on `event_log.event`:** `0233`, `0236`, `0237` and `0241_runtime_appends_question_expired` build or rebuild partial indexes with
  `CREATE INDEX` (not `CONCURRENTLY`: the migrator runs a file in a transaction). That takes a SHARE lock, so
  appends to the event log wait while an index builds, and the build reads the whole table once. `0236` also
  drops two indexes first (ACCESS EXCLUSIVE), so reads of the table wait too until the rebuild ends. The
  files say the indexes start empty (no `question.*` event exists yet), but a partial index still has to scan
  the table. Appends block for as long as that scan takes: seconds on a small install, longer on a large event
  log. Not measured on a production-size table. Run the migration at a quiet time, with tasks stopped.
  `0235`, `0238`, `0239_agent_worker_question_source_owner`, `0240` and
  `0241_runtime_appends_question_expired` also `DROP POLICY` / `CREATE POLICY` on `event_log.event`
  (ACCESS EXCLUSIVE, short). Each file sets `lock_timeout = 5s` except `0239_routine_paused_by` and
  `0242_question_open_count`. If a file with the setting cannot get its lock it rolls back and the next
  `migrate` run retries it: a `lock timeout` error in the `migrate` log means "run it again", not "broken".
  `0239_routine_paused_by` has no timeout, so its `ALTER TABLE` on `scheduling.routine` waits for its lock as
  long as it takes. `0242` only creates two functions (catalog locks only).
- `0239_routine_paused_by` adds `scheduling.routine.paused_by` and marks every routine that is switched off
  today as **paused by the user**. After the upgrade an unattended (routine-triggered) run can no longer
  resume such a routine; only a person or an attended run can (#979, Refs #544). `0243` (#1005) makes the
  plan follow-up routine stay off when the user paused it.
- `0234` and `0236` replace `event_log.thread_event_ids`. `0238`, `0239_agent_worker_question_source_owner`,
  `0240` and `0241_runtime_appends_question_expired` replace event-log policies for `agent_worker_writer` and
  `runtime_service` (one new event type or one new pin each). `0243` replaces
  `scheduling.plan_follow_up_ensure`. Each keeps owners and grants.
- `0241_ask_user_tool` seeds the `ask_user` tool (#996) and widens the first-party tool lists in a few
  policies and in `registry.purge_agent`. No agent gets the tool: grant it per agent. It is blocked for
  unattended (routine) runs. `0242_question_open_count` (#996) adds two functions so an agent cannot have more
  than one open question per task.
  The new services need the new schema. Not tested: older services against it (see Rollback).

### EKS and GKE network policy (#962, #1001; Refs #961), staging first

`infra/tofu/providers/aws` now manages the `vpc-cni` addon with `enableNetworkPolicy = "true"`. Before this the
EKS VPC CNI ignored every `NetworkPolicy`, so the chart's Keycloak and Temporal policies were inert. After
`tofu apply` **every `NetworkPolicy` in the cluster starts being enforced**, not only the chart's two.

- **Do it on staging first** and run the checks in `infra/tofu/providers/aws/README.md`: `aws-node` pods 2/2
  Running; `kubectl get policyendpoints -A` lists `keycloak`, `temporal-frontend`, `temporal-internal`;
  Keycloak and the Temporal pods stay Ready for more than 10 minutes; a pod outside the allow-list times out on
  `keycloak-http:80` and `temporal-frontend:7233` while login and an agent-worker workflow still work.
- The first apply adopts the self-managed `aws-node` DaemonSet and restarts it. It overwrites hand-set
  settings on it (prefix delegation, custom networking, warm IP targets): put them into the addon
  configuration. Needs VPC CNI addon 1.14+, Kubernetes 1.25+, node kernel 5.10+.
- **Risk:** the network policy agent has dropped kubelet probes before (aws/amazon-vpc-cni-k8s#2571,
  aws/aws-network-policy-agent#139). If it happens here Keycloak crash-loops (login outage) and Temporal
  restarts (workflow outage). Not verified for the addon version EKS picks for 1.35.
- **Metrics scrapers:** Keycloak port 9000 and the Temporal metrics ports are denied to any scraper until you add
  it to `extraIngress` / `extraInternalIngress`. Do this before the apply where a scraper runs.
- **Rollback:** removing the addon block does not turn enforcement off. Set `enableNetworkPolicy = "false"` in the
  addon configuration, or set `networkPolicy.keycloak.enabled` and `networkPolicy.temporalFrontend.enabled` to
  `false` in the chart values.
- **GKE (#1001):** `infra/tofu/providers/gcp` now sets `network_policy { enabled = true, provider = "CALICO" }`
  and the `network_policy_config` addon, so NetworkPolicies are enforced there too. On an existing cluster GKE
  recreates the nodes once (a rolling node restart): plan a window and check staging first. Not verified: no
  `tofu plan` or `apply`, and no live check that a pod outside the allow-list is blocked.
- Compose, kind and k3s: nothing changes in this range (#1001 only pins the setting in the Hetzner README).

### Order of steps

1. Stop or drain running tasks (check 1). Back up Postgres and the Temporal database (check 2).
2. Compose: set the three Vault tokens in `.env` (check 3). Helm: decide on `vaultPolicies.enabled` (check 4).
3. EKS or GKE: `tofu apply` for the network policy on staging, run its checks, then prod (that section).
4. Deploy `87c169fc`: `helm upgrade ...` with your overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`. Migrations run first.
5. Check that `migrate` ended with exit 0 and applied the 13 files (or says "applied 0" on a re-run).
6. Run the smoke checklist, then start tasks again.

### Rollback

- Not covered by a tested procedure in the repo.
- Migrations are additive and have no down step. Older services were not tested against the new schema
  here; the changes only add columns, indexes, types and policies, so they should run, but without the
  question features. Do not drop the new columns, indexes or policies by hand to roll back.
- The new policies on `event_log.event` allow the new event types for the new services only, so rolling the services
  back needs no schema change.
- `0239_routine_paused_by` marks routines that were off as paused by the user. A rollback does not undo that.
- Keep `TEMPORAL_PAYLOAD_KEY` and drain tasks before a rollback (previous entry).
- Compose Vault tokens: a rollback to an image from before #970 reads only `VAULT_DEV_ROOT_TOKEN`; this works only
  while `VAULT_REVOKE_SHARED_TOKEN` was never set to `1`. After a revoke, see the Compose entry.
- Network policy: see its rollback above. `tofu` alone does not revert enforcement.

### Post-deploy smoke checklist

- [ ] `migrate` exited 0 and `agent-runtime`, `agent-worker`, `task-scheduler` are up with 0 restarts and no
      `TEMPORAL_PAYLOAD_KEY` error.
- [ ] Compose: `model-gateway`, `oauth-broker` and `egress-proxy` are up; save an LLM key; make one
      credentialed egress request (each uses its own token).
- [ ] Helm with `vaultPolicies.enabled=true`: `kubectl get configmap <release>-vault-policies` has three
      `magnet-*.hcl` keys, and each service's token carries only its own policy.
- [ ] A task starts and runs to completion; the UI loads; an existing option question card (if one exists) still
      renders and answering it returns 404 once it has expired.
- [ ] A routine the user paused earlier is not resumed by an unattended run; a user can switch it on.
- [ ] EKS or GKE: the staging checklist above passed before prod.

Not verified for this entry: nothing here was run against a real cluster, Compose host or large database.
Lock times, replay of old workflow histories, and the EKS probe behaviour are reasoned from the files
and the migrations' own comments, not measured.

## Compose: per-service Vault tokens (#970) and retiring the shared token (#819)

**Who:** Compose installs (`docker compose`, `pnpm infra:up`, `pnpm dev:all`). Helm does not need the three
variables: it already reads one Vault token per service from `magnet/<svc>/vault`. Retiring an old shared Vault
token on Helm is a separate, manual step: see [the Helm entry](#helm-retiring-a-shared-vault-token-819).

**Breaking since #970:** `vault-init` and the three Vault clients require `VAULT_MODEL_GATEWAY_TOKEN`,
`VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN`. With an older `.env`, `docker compose up` stops with
`set in .env` before anything changes.

**New, opt-in:** `VAULT_REVOKE_SHARED_TOKEN`. Empty (the default) keeps the deprecated shared
`VAULT_DEV_ROOT_TOKEN` token, exactly as #970 left it. That token has the `magnet-services` policy: read, write and
delete on every user's secrets. No service in this repo uses it, but it stays valid until you retire it.

### Order of steps (Compose)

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

## Helm: retiring a shared Vault token (#819)

**Who:** Helm installs where `magnet/model-gateway/vault`, `magnet/oauth-broker/vault` and
`magnet/egress-proxy/vault` hold a token you issued before the per-service policies (#993), above all one broad
token pasted into all three entries. The chart creates and revokes no Vault token, so before this change nothing
in the repo ever revoked such a token. If you issued the three tokens with their own policies, only the rotation
case below applies.

**New, opt-in, nothing changes until you run it:** `infra/vault/helm-issue-tokens.sh`, with two modes. It is not
part of `helm install` or `helm upgrade`; the chart renders and behaves as before.

1. `infra/vault/helm-issue-tokens.sh issue` writes the three policies, creates three new tokens (one per service,
   only its own policy) and stores them in the three entries. It revokes nothing.
2. Let External Secrets sync, restart the three services, check that they work.
3. `infra/vault/helm-issue-tokens.sh revoke-previous` revokes the tokens the entries held before (all older KV
   versions), each one alone (`revoke-orphan`, so its child tokens stay valid), and warns about a deleted or
   destroyed version it cannot read. The operator token needs `sudo` on `auth/token/revoke-orphan`. Export
   `VAULT_OLD_SHARED_TOKEN` as well (read it with `read -r -s`, never in the command line) when the old shared token
   was never stored in those entries.

**If something breaks after step 3:** a service still running with the old token gets 403 from Vault. Restart it
so it reads the new token. A revoked token cannot be restored; run `issue` again for a fresh one.

Details, the variables and how to find an old token you cannot name are in the
[Helm README](../deploy/helm/magnet/README.md#per-service-vault-tokens-819).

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
