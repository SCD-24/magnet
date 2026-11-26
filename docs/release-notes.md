# Release notes

Upgrade-time changes for operators, newest first. Each entry says who is affected and what to do.
There are no tagged releases yet, so entries are keyed by the change that introduced them.

## Upgrade from 5976c877 (#939) to b2466177 (#1028): full runbook, Temporal authorizer, Keycloak TLS, Vault root token

**Who:** everyone who runs a build from `5976c877` (the deployed commit this note was written for) and moves to
`main` at `b2466177` or newer. This is the one place to read first. It covers `5976c877..b2466177`, 56 commits:
the two entries below it (`5976c877..0a9c2169` and `0a9c2169..87c169fc`, 41 commits, kept as they are for the
detail) plus the 15 commits `87c169fc..b2466177` described here. A host that already runs `87c169fc` only needs the
sections marked **new since 87c169fc**.

**There are 13 database migrations in the whole range and none after `87c169fc`.** Everything new since
`87c169fc` is deploy configuration: Helm values and hooks, Compose services, scripts. The rest is web-app,
platform-api and agent code that needs a normal full deploy (#1010, #1013, #1014, #1016, #1019, #1029).

### What an operator has to do, all in one table

| Change | Affects | Action before you deploy |
| --- | --- | --- |
| Migrations `0233`-`0243`, 13 files, including a duplicate `0239` and `0241` (#957 .. #1008) | every install | None to prepare; they run first in the deploy ([list](#migrations-in-this-range)). Back up first. |
| `TEMPORAL_PAYLOAD_KEY` (#947) | all installs: `agent-runtime`, `agent-worker`, `task-scheduler` | **Create it.** Helm: Vault `magnet/temporal/payload-codec`, key `key`. Compose: host `.env`. Format `k1:$(openssl rand -base64 32)`. Details: [earlier entry](#upgrade-from-5976c877-939-to-0a9c2169-956-temporal-payload-key-keycloak-master-realm-helm-checks). |
| Per-service Vault tokens in `.env` (#970, #976) | Compose | **Set `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN`, `VAULT_EGRESS_PROXY_TOKEN`** (three different random values, all different from `VAULT_DEV_ROOT_TOKEN`), or `up` stops with `set in .env`. [Compose entry](#compose-per-service-vault-tokens-970-and-retiring-the-shared-token-819). |
| Script `infra/vault/helm-issue-tokens.sh` (#1022) | Helm, optional but recommended | Run `issue` before the upgrade (or later), restart the three services, then `revoke-previous`. Tokens last 2160h (90 days) and nothing renews them: calendar the next `issue`. [Helm entry](#helm-retiring-a-shared-vault-token-819). |
| Vault root token no longer stored (#1028) | Compose | **Stop using the file `root-token` on the `vault-init-data` volume** (scripts, runbooks). `vault-init` revokes and deletes it on the first `up`. See [below](#vault-root-token-is-no-longer-stored-1028-new-since-87c169fc). |
| Temporal authorizer, enforce mode, internal frontend (#1011, #1024) and the SAN pre-upgrade check (#1026) | Helm with `temporalTls.enabled` (`values-saas.yaml`, `values-selfhost.yaml`, kind) | **Provide the Magnet Temporal server image, check the four client certificates, check the internode CA.** See [below](#temporal-authorizer-in-enforce-mode-1011-1024-1026-new-since-87c169fc). Breaking. |
| Keycloak https listener (#1021) | Compose: automatic. Helm: opt-in `keycloakTls.enabled` | Helm opt-in: write Vault `magnet/keycloak/tls` first. Both: expect one Keycloak restart. See [below](#keycloak-https-listener-1021-new-since-87c169fc). |
| NetworkPolicy enforcement on EKS (#962) and GKE (#1001) | `tofu apply` of `infra/tofu/providers/aws` or `gcp` | Staging first; GKE recreates the nodes once. [Section](#eks-and-gke-network-policy-962-1001-refs-961-staging-first). |
| Encrypted backup and restore (#1027) | Compose | **Not in this range.** The PR is open, not merged at `b2466177`. Nothing to deploy or configure; take your own backups (step 1 below). |
| `ask_user` tool, `0241_ask_user_tool` (#996, #1009, #1012) | agents | Nobody has it until you grant it per agent. It is refused in unattended runs, now also inside `agent-worker` (#1012). |
| Step-up for risky settings (#945), routines (#951), Keycloak `master` realm (#940) | all | Behaviour changes, no setup. [Earlier entry](#upgrade-from-5976c877-939-to-0a9c2169-956-temporal-payload-key-keycloak-master-realm-helm-checks). |
| Agent link pill, rail sections, task status "waits for your answer" (#1010, #1013, #1014, #1016, #1019, #1029) | web-app, platform-api, agent-runtime | None. Deploy all services together: web-app reads the new optional `question` field of the task status (#1010), and the roster in the prompt context gets an optional `id` (#1029). Both are additive. |
| `gate:verify` refuses a PR body without an `Agent:` line (#1023) | contributors only | Not an operator action. |

### Migrations in this range

`migrate` applies the 13 files in file-name order, one transaction each, before the new services start (Compose
one-shot, Helm hook Job). All are additive and have no down step:

| File | Subject |
| --- | --- |
| `0233_question_events_indexes` | indexes for question events |
| `0234_thread_event_ids_questions` | `event_log.thread_event_ids` includes questions |
| `0235_question_answered_event` | event type `question.answered` and its policy |
| `0236_question_types_explicit` | explicit question types, rebuilds indexes |
| `0237_question_asked_once_idx` | one `question.asked` per question |
| `0238_agent_worker_question_asked` | policy for `agent_worker_writer` |
| `0239_agent_worker_question_source_owner` | policy pin for `agent_worker_writer` |
| `0239_routine_paused_by` | `scheduling.routine.paused_by`; routines that are off become "paused by the user" |
| `0240_runtime_reads_question_answered` | `runtime_service` may read `question.answered` |
| `0241_ask_user_tool` | seeds the `ask_user` tool |
| `0241_runtime_appends_question_expired` | `runtime_service` may append `question.expired` |
| `0242_question_open_count` | two functions: at most one open question per task |
| `0243_follow_up_ensure_paused_by` | plan follow-up routine stays off when the user paused it |

The **duplicate numbers `0239` and `0241` are not an error**: the migrator sorts by the whole file name and records
it. A run from a `5976c877` database reports 13 applied files; a second run applies none. Lock behaviour (SHARE lock
on `event_log.event` while four files build indexes, `lock_timeout = 5s` and "run it again" on a lock error) is in the
[entry for `0a9c2169..87c169fc`](#upgrade-from-0a9c2169-956-to-87c169fc-1009-migrations-0233-0243-vault-tokens-network-policy);
run the migrations with tasks stopped.

### Vault root token is no longer stored (#1028), new since 87c169fc

**Who:** Compose installs (`vault-init`). Helm has no `vault-init`.

- Before: `vault-init` saved the initial root token as `root-token` on the `vault-init-data` volume.
- Now: a first run keeps the root token in memory and revokes it when the script exits. Every later run makes a
  root token from the unseal key (`vault operator generate-root`) and revokes it on exit. The token has no expiry:
  it lives only until `vault-init` exits, so a hard kill (`docker kill`, host crash) can leave a valid root token
  behind. If that happens, revoke it by hand. An install
  that still has the file uses that token once, revokes it and deletes the file. A stored token that is already
  dead is replaced from the unseal key.
- **Do not confuse the two names.** The Vault root token is gone. `VAULT_DEV_ROOT_TOKEN` in `.env` is the
  deprecated *shared services token* (policy `magnet-services`, see the Compose entry); it stays set and is
  unaffected.
- **Operator action:** anything of yours that read `root-token` from the volume stops working after the first `up`.
  Use the generate-root flow with the unseal key instead.
- **The unseal key stays on the volume.** Whoever is root on the host can still make a root token, so this removes a
  standing credential, not host-root access. Back up `vault-init-data` and `vault-data` together: without the
  unseal key the Vault cannot be opened. **Those two together are the unseal key plus all Vault data: a copy is a
  full compromise.** Encrypt the backup, restrict access to it and do not store it on the same host.
- **If the revoke fails, `vault-init` exits non-zero** ("could not revoke the root token used by this run; revoke it
  by hand") and every service that waits for `vault-init` stays down. Check the `vault-init` log after the first `up`.
- **Rollback trap:** an image from before #1028 refuses to run when `root-token` is missing ("Vault is initialised but
  .../root-token are missing", exit 1). After this upgrade the file is gone, so a Compose rollback of `vault-init`
  needs a root token written back to `root-token` by hand. Reasoned from the old script, not tried. See Rollback.

### Temporal authorizer in enforce mode (#1011, #1024, #1026), new since 87c169fc

**Who:** Helm installs with `temporalTls.enabled=true` (the saas and selfhost overlays, the kind smoke) and the
in-cluster Temporal. Compose runs the stock Temporal image and is unchanged. With `temporal.externalAddress` no
authorizer and no check run, and the frontend NetworkPolicy does not apply: restrict the network yourself.

**What changes.** The Temporal server image is now `ghcr.io/scd-24/magnet-temporal-server`, the stock
`temporalio/server` 1.32.2 (the version of the subchart and Compose, so no Temporal schema change) with Magnet's
claim mapper and authorizer, built from `infra/temporal-server` by `deploy/docker/temporal-server.Dockerfile`. The
frontend runs it with `MAGNET_TEMPORAL_AUTHZ_MODE=enforce`. The caller is the single URI SAN
`spiffe://<trust domain>/<service>` of the client certificate (trust domain `magnet.local` unless
`MAGNET_TEMPORAL_TRUST_DOMAIN` says otherwise). Allowed, in namespace `default` only: `agent-runtime` and
`agent-worker` as workers (never namespace administration), `task-scheduler` `StartWorkflowExecution` and
`DescribeNamespace`, `policy-guard` `SignalWorkflowExecution`. Every other certificate that chains to the frontend CA
gets nothing except health and `GetSystemInfo`. `internal-frontend` is now enabled: Temporal's own system worker, the
admin tools and the namespace job use it.

**The render now fails** with `temporalTls.enabled=true` when a Temporal service runs another image, when
`internal-frontend` is off, or when `temporal.server.frontend.additionalEnv` (or, if that is unset, `temporal.server.additionalEnv`) does not set
`MAGNET_TEMPORAL_AUTHZ_MODE` to `enforce`. `audit` renders only with `temporalAuthz.allowAudit=true` and is meant
for one release. The overlays in the repo set all three; **your own overlay or values must set them too.**

**Operator actions before `helm upgrade`:**

1. **The image must exist in your registry.** `deploy.yml` builds it and writes `temporal.server.image.tag:
   <sha>@<digest>` into `images-values.yaml`; the overlays default to `repository: ghcr.io/scd-24/magnet-temporal-server`,
   `tag: 0.0.0-dev`. If you do not deploy through `deploy.yml`, build it
   (`docker build -f deploy/docker/temporal-server.Dockerfile .` from the repository root), push it, and set
   `temporal.server.image.repository` and `tag`. Whether `0.0.0-dev` matches how self-host images are published is still open (#1025): set a tag you pushed.
2. **Each of the four clients' `tls.crt` needs exactly one URI SAN `spiffe://<trust domain>/<svc>`**: `agent-runtime`,
   `agent-worker`, `task-scheduler`, `policy-guard` in Vault `magnet/<svc>/tls`. A client without it is denied, its
   workflows stall, and no pod crash-loops, so a rollout check does not notice. #1026 checks it for you: a
   `pre-install,pre-upgrade` hook Job `<release>-temporal-san-check` (hook weight -15, before `db-bootstrap` at -10 and
   `migrate` at 0) reads the four certificates from Vault and **fails the release** naming the client and the reason,
   before any new pod rolls out and before the migrations run. It needs the External Secrets operator to sync its hook
   ExternalSecret and `node` in the migrator image. It checks the SAN only, not chain, validity or key usage. Switch it off
   with `temporalAuthz.checkClientSans=false`; it is not rendered in `audit` mode. If you are unsure of your certificates, use
   `MAGNET_TEMPORAL_AUTHZ_MODE=audit` with `temporalAuthz.allowAudit=true` for one release, look for
   `Temporal call would be denied by the authorizer.` lines for the four clients in the frontend logs, then remove both.
3. **The internode CA must not trust the service CA.** `internal-frontend` treats every caller that chains to the
   internode `ca.crt` as a Temporal system administrator. Check `magnet/temporal/internode-tls`.
4. Plan for **a Temporal restart** (new image, new `internal-frontend` pods): workflows are unavailable during it.
   This is one more reason to drain tasks first.

Not verified: the image was never built here, no real Temporal ran in enforce mode, and the hook Job never ran in a
cluster (#946 and #1025 are open for the live checks).

### Keycloak https listener (#1021), new since 87c169fc

**Compose, automatic.** `tls-init` now also issues a Keycloak server certificate from the dev CA (SAN `keycloak`,
`localhost`, `127.0.0.1`) into `${MAGNET_TLS_DIR:-./infra/tls/dev}/keycloak`. Keycloak serves https on 8443 inside
the Compose network (not published to the host) and now waits for `tls-init`. The `keycloak-realm-security` one-shot
uses `https://keycloak:8443` and trusts only that CA (`KC_CA_FILE`; no insecure switch). Port 8080 stays for the
services and the host. No `.env` change. The `keycloak` container is recreated: expect a short login outage. A
missing `keytool` in the Keycloak image makes the one-shot fail (exit 2); it does not block other services. A
Keycloak that rejects the certificate or the new settings is a login outage, not only a failed one-shot.
**If you supply your own `MAGNET_TLS_DIR`** without the CA key (`ca.key`), `tls-init` cannot sign and writes no
`keycloak/` directory, so the `keycloak` container has no certificate and does not start (login outage). Provide
`keycloak/{tls.crt,tls.key,ca.crt}` in that directory before the upgrade (the key readable by uid 1000, SAN `keycloak`).
Reasoned from `scripts/dev-tls-init.mjs`, not run.

**Helm, opt-in.** `keycloakTls.enabled` defaults to `false`; nothing changes for the hook. To turn it on:

1. **First** write Vault `magnet/keycloak/tls` with `tls.crt`, `tls.key` and `ca.crt`. The certificate needs the SAN
   `<keycloak fullname>-http.<namespace>.svc` (for example `keycloak-http.magnet.svc`).
2. Then set `keycloakTls.enabled=true` and upgrade. With the Secret missing, Keycloak refuses to start (a login
   outage); with a wrong SAN or CA the post-upgrade `keycloak-realm-security` Job fails and so does the release.
3. The hook then calls `https://<fullname>-http.<namespace>.svc:8443/auth`; the NetworkPolicy allows it on 8443 only.
   `realmSecurity.keycloakUrl` must be https while `keycloakTls.enabled`.

Regardless of the switch, the `keycloak` subchart values gained an optional `tls` volume and two `envFrom` entries, so
**the Keycloak StatefulSet rolls on this upgrade** (brief login outage). The plain HTTP listener stays on, and the
services' `OIDC_ISSUER` still use it; moving them to https is not done (#905, #919 stay open). Not verified: no Keycloak
26.8.2, `kcadm.sh --truststore` or `keytool` was run.

### Steps in order

1. **Back up** Postgres (including the Temporal and Keycloak databases). Compose: also the `vault-data` and
   `vault-init-data` volumes (Vault and its unseal key). Record the running commit and image tags. The two Vault
   volumes together are a full Vault compromise: encrypt the copy, restrict access, keep it off the host.
   The `vault-init-data` copy alone holds the unseal key and, on an install that still has the file, the old
   `root-token`: treat it as a **root credential** for Vault, not as an ordinary backup.
   The repo has no tested backup tool in this range (#1027 is not merged).
2. **Stop or drain running tasks**: none `running` or waiting. #971 and #973 changed the task workflow and a task that
   is mid-flight while pods roll can meet old and new workflow code (replay not verified); the Temporal restart and
   the payload codec add to that.
3. **Create `TEMPORAL_PAYLOAD_KEY`** and store it in your secret manager or Vault backup, **separately from the
   Postgres/Temporal backup**: the key next to the ciphertext it protects undoes the codec. Keep it for as long as you
   keep any Temporal backup taken after the upgrade (without it those payloads cannot be read).
4. **Compose:** set the three per-service Vault tokens in `.env`. Keep `VAULT_DEV_ROOT_TOKEN`; leave
   `VAULT_REVOKE_SHARED_TOKEN` empty until you have checked that nothing else uses the shared token.
   **Helm:** run `infra/vault/helm-issue-tokens.sh issue` if you want per-service tokens (optional); render your
   overlays with `helm template` and fix what the new checks refuse (`from: [{}]` in `extraIngress`, OIDC URL in
   `secretEnv`, Temporal image/mode/internal-frontend from the section above); make sure the `magnet-keycloak-admin`
   Secret holds the current admin credential (the `master` realm lockout, earlier entry).
5. **Helm:** have the Temporal server image ready and the four client certificates and the internode CA checked
   (section above). Decide whether to switch on `keycloakTls` now (write its Vault path first) or later.
6. **EKS / GKE:** `tofu apply` of the network policy on staging, run its checks, then prod. Add metrics scrapers to
   `extraIngress` / `extraInternalIngress` first.
7. **Deploy `b2466177` (or newer)**: `helm upgrade ...` with your overlays, or
   `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build`. Helm order:
   hook ExternalSecret and ConfigMap (-20), `temporal-san-check` (-15), `db-bootstrap` (-10), `migrate` (0), the
   release, `keycloak-realm-security` (post-upgrade). Compose: `db-bootstrap`, `migrate`, `tls-init` and `vault-init`
   (revokes the old root token) run as one-shots, then the services follow their `depends_on`.
8. Check that `migrate` exited 0 and applied 13 files (a re-run says 0). Check the `vault-init` log (Compose) and the
   `temporal-san-check` Job log (Helm).
9. **Helm, after the services run with the new tokens:** `infra/vault/helm-issue-tokens.sh revoke-previous`.
   **Compose:** once nothing else uses the shared token, set `VAULT_REVOKE_SHARED_TOKEN=1` and `up -d vault-init`.
10. Run the smoke checklist, then start tasks again.

### Rollback

- No procedure in this range was tested. Roll the services back together and keep `TEMPORAL_PAYLOAD_KEY` (history
  written after the upgrade is ciphertext that a pre-#947 service cannot read; restoring the pre-upgrade Temporal
  backup loses what came after).
- **Migrations:** additive, no down step, do not drop anything by hand. Older services against the new schema were not
  tested. `0239_routine_paused_by` is not undone.
- **Temporal authorizer:** the image carries no data change. To roll back, use `helm rollback <release> <revision>`
  or deploy the previous commit's chart. Do not set stock image / `internal-frontend` off on the new chart with
  `temporalTls.enabled=true`: the render is refused (see above). For a faster relief set the mode to `audit` together with
  `temporalAuthz.allowAudit=true`: denials are then logged and allowed. A Temporal restart happens either way.
- **Keycloak TLS:** set `keycloakTls.enabled=false` (the hook goes back to `http://keycloak-http/auth`). The
  StatefulSet rolls on this upgrade even with TLS off (the Keycloak env and volume entries changed), so expect
  a restart either way. Compose: the earlier image simply ignores the extra certificate. The `master` realm lockout and password policy stay in the
  realm either way.
- **Vault, Compose:** a revoked token cannot be restored. After #1028 the file `root-token` is gone and an image from
  before #1028 stops at "root-token are missing". Make a root token with `vault operator generate-root` from the
  unseal key and write it to `root-token` on `vault-init-data` (create it with `install -m 0600`, owner root). The
  old `vault-init` reads that file on every `up` and never replaces it, so **leave the token in the file while you
  run the old image**; revoking it makes the next `up` fail with 403 and the three Vault clients stay down. This
  brings the standing root credential back. On roll-forward the new `vault-init` uses it once, revokes it and
  deletes the file. Not tried. For the shared services token and `VAULT_REVOKE_SHARED_TOKEN`, see the Compose entry.
- **Vault, Helm:** a revoked old token is gone; run `helm-issue-tokens.sh issue` again and restart the services.
- **Network policy:** `tofu` alone does not revert enforcement; see the rollback in its section.

### Post-deploy smoke checklist

- [ ] `migrate` exited 0 (13 files applied from `5976c877`); `agent-runtime`, `agent-worker` and `task-scheduler` are up
      with 0 restarts and no `TEMPORAL_PAYLOAD_KEY` error; the key never appears in logs.
- [ ] Start a task; it runs to completion; the new workflow's payloads in Temporal are `binary/encrypted`.
- [ ] Helm: the `temporal-san-check` Job completed (or you set `checkClientSans=false` on purpose);
      `kubectl get pods` shows the Magnet image (`magnet-temporal-server`) on `frontend`, `history`, `matching`, `worker`
      and a running `internal-frontend`; the frontend logs show no `PermissionDenied` for the four clients and the
      workflow above still ran; `temporal` namespace commands from admin-tools still work through the internal frontend.
- [ ] A pod outside the four clients, or a certificate without the SPIFFE SAN, is denied on the frontend (Helm).
- [ ] Compose: `vault-init` exited 0; `docker compose run --rm --no-deps --entrypoint ls vault-init /vault/init`
      shows `unseal-key` and no `root-token` (the `vault-init` log shows the revoke; do not copy an old root token out
      to test it, that creates the credential copy #1028 removes);
      model-gateway, oauth-broker and egress-proxy are up and each uses its own token (save an LLM key; make one
      credentialed egress request).
- [ ] Keycloak is Ready; login still works through the usual URL; `keycloak-realm-security` completed (Compose service
      exit 0, Helm Job); `GET /admin/realms/master` and `/magnet` show `bruteForceProtected: true`. With
      `keycloakTls.enabled`: the Job log shows it talked to `https://...:8443`.
- [ ] Helm with `vaultPolicies.enabled=true`: the ConfigMap `<release>-vault-policies` has three `magnet-*.hcl` keys, and
      each service token carries only its own policy.
- [ ] A question card renders in chat and the task status shows that the task waits for the answer; an agent reply can use
      the agent link pill; a routine the user paused is not resumed by an unattended run.
- [ ] EKS / GKE: the staging checklist passed before prod.

Not verified for this entry: nothing here was run against a real cluster, Compose host, Vault, Keycloak or Temporal.
Statements come from the merged commits, the migrations, the READMEs and the scripts. Lock times, replay of old workflow
histories, the Keycloak and Temporal live behaviour and the EKS probe behaviour are reasoned, not measured.

## Upgrade from 0a9c2169 (#956) to 87c169fc (#1009): migrations 0233-0243, Vault tokens, network policy

**Who:** everyone who runs a build from `0a9c2169` or older and moves to `87c169fc`. Moving to `main` after
`87c169fc`, read the [full runbook](#upgrade-from-5976c877-939-to-b2466177-1028-full-runbook-temporal-authorizer-keycloak-tls-vault-root-token)
first. This covers the commits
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
- Keep `TEMPORAL_PAYLOAD_KEY` (Vault path / host `.env`; stored apart from the Temporal backup) even when rolling back: history written after the upgrade is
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
