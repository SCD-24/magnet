# magnet Helm chart

## What it deploys

One Deployment and Service per enabled service in `values.yaml`, which is generated from
`deploy/services.yaml` (never hand-edit it). Temporal, Keycloak and SPIRE are optional
dependencies gated by `temporal.enabled`, `keycloak.enabled` and `spire.enabled`.

## Backups

The chart has **no backup mechanism**, and `deploy/backup/backup.sh` does not work on Kubernetes (it reads Docker volumes). Back up the
Postgres database, Vault, the shared-files object store and the agent computers' state with your cluster's tools, and expire them on
the same 30 days. See `deploy/backup/README.md`, "Scheduled backup" (Helm paragraph). Nothing here tests this.

## Values files

- `values.yaml`: generated defaults for every service.
- `values-saas.yaml`: digest-pinned images, public ingress with TLS, replicated stateless APIs.
- `values-selfhost.yaml`: in-cluster Temporal and Keycloak, SPIRE on, single replicas.
- `ci/kind-values.yaml`: CI smoke overlay for kind with locally loaded images.

Helm sets no `MAGNET_INSECURE_DEV_AUTH`, and the chart refuses to render if a service env sets it. Every service that calls or serves another service runs inter-service mTLS (all but the static web-app): its certificate comes from Vault at `magnet/<svc>/tls` through the existing ExternalSecret path (`tls.crt`, `tls.key`, `bundle.pem`, mounted read-only), and its peer identity is `spiffe://magnet.local/<service-name>`. The SaaS and self-host overlays run the Node services with `NODE_ENV=production`.

## Dependency upgrades

The Temporal subchart jumped from 0.62.0 to 1.8.0 and its values keys changed
(`persistence.datastores.*`); it is now 1.9.0 (server 1.32.3). This is verified for fresh installs only. Do not upgrade an existing
release across that jump in one step; upgrade through intermediate Temporal versions, or reinstall
a non-production environment.

The OpenTofu Vault module pins only the server image (`vault_image_tag`). The agent injector image
follows the chart default for `vault_chart_version`; set `injector.image.tag` if you need it pinned.

## Keycloak NetworkPolicy (#933, part of #919)

While `keycloak.enabled`, `templates/networkpolicy-keycloak.yaml` renders a default-deny-ingress `NetworkPolicy`
(`<release>-keycloak`) on the Keycloak pods. It allows only, on the HTTP container port
(`networkPolicy.keycloak.httpPort`, 8080): (1) the ingress controller or front door, matched by
`networkPolicy.keycloak.ingressController.namespace` (default `traefik`) and `.podLabels` (default
`app.kubernetes.io/name: traefik`, the defaults of `infra/tofu/modules/cluster`); (2) the release's pods in
`networkPolicy.keycloak.allowedServices` (platform-api, event-ingestion, policy-guard; a test keeps the list equal to the
services whose `OIDC_ISSUER` defaults to the in-cluster Keycloak) and the `keycloak-realm-security` hook Job (only with
`realmSecurity.enabled`). It also allows (3) the Keycloak pods themselves (cluster cache), any port. The management
port (9000: health, metrics) and 8443 are open to nothing else (except, with `keycloakTls.enabled`, the hook Job on 8443, see "Keycloak TLS listener and the https hook"), and so are other pods, other namespaces and a second
ingress. Set `networkPolicy.keycloak.enabled=false` to drop it.

Rule (1) does not depend on `ingress.enabled`: a self-host install (`ingress.enabled=false`, `keycloak.externalUrl`
set) serves Keycloak through the operator's own controller, and the same path carries the services' OIDC
discovery/JWKS calls, because with `keycloak.externalUrl` or an ingress host their `OIDC_ISSUER` is the public https URL
and loops back in through the controller. `allowedServices` covers only the in-cluster `http://keycloak-http` default
(dev, kind). On any controller other than the tofu Traefik, set `ingressController.namespace` and `.podLabels`, or the
policy blocks login and the services' key fetch. `namespace: ''` drops rule (1) (do that only if nothing outside the
namespace should reach Keycloak). Kubelet probes are normally exempt from NetworkPolicy, but a few CNIs enforce them:
check yours. Prometheus or another caller goes into `networkPolicy.keycloak.extraIngress` as raw rules (each needs a
`from`; an empty selector such as `namespaceSelector: {}` or an `ipBlock` of `0.0.0.0/0` opens Keycloak to everyone,
including port 9000), for example:

```yaml
networkPolicy:
  keycloak:
    extraIngress:
      - from:
          - namespaceSelector:
              matchLabels: { kubernetes.io/metadata.name: monitoring }
            podSelector:
              matchLabels: { app.kubernetes.io/name: prometheus }
        ports:
          - { protocol: TCP, port: 9000 }
```

Trust boundary: the release namespace. Anyone who can create pods there can label one `part-of=magnet`,
`instance=<release>`, `name=platform-api` and reach Keycloak on 8080 (same model as the Temporal policies); they can
usually read `magnet-keycloak-admin` anyway.

Not covered: a NetworkPolicy cannot filter by URL path, so the controller can still request `/auth/admin` (hidden by the
ingress routes only, #930); it needs a CNI that enforces NetworkPolicy (Calico, Cilium, ...; without one it is inert);
there is no egress policy; it was rendered and unit-tested, not tried on a live cluster (the kind CI install runs with
`keycloak.enabled=false`). Open on #933: admin MFA, live check, and making the separate admin
hostname the default (next sections).

## Temporal frontend NetworkPolicy

The Temporal frontend (`temporal-frontend:7233`) has no authentication or TLS (#906). While `temporal.enabled`,
`templates/networkpolicy-temporal.yaml` renders a `NetworkPolicy` that selects the frontend pods and allows
ingress only from (1) the platform's Temporal clients in the release, on the frontend port, listed in
`networkPolicy.temporalFrontend.allowedServices` (agent-runtime, agent-worker, task-scheduler, policy-guard; a test
keeps the list equal to the services whose `TEMPORAL_ADDRESS` is `temporal:7233`) and (2) the Temporal subchart's own
pods. Everything else is denied, including other pods and namespaces. A second policy (`magnet-temporal-internal`)
covers history, matching, worker and internal-frontend, which accept unauthenticated gRPC too: only the subchart's own
pods may reach them. Add other callers as raw rules in `networkPolicy.temporalFrontend.extraIngress` (frontend pods)
and `networkPolicy.temporalFrontend.extraInternalIngress` (history, matching, worker, internal-frontend pods); set
`...enabled=false` to drop the policies. Each rule needs a `from`. For example, to let a Prometheus in the `monitoring`
namespace scrape the Temporal metrics port (9090 in the subchart, check `temporal.server.metrics`) on all server pods:

```yaml
networkPolicy:
  temporalFrontend:
    extraIngress: &prom
      - from:
          - namespaceSelector:
              matchLabels: { kubernetes.io/metadata.name: monitoring }
            podSelector:
              matchLabels: { app.kubernetes.io/name: prometheus }
        ports: [{ protocol: TCP, port: 9090 }]
    extraInternalIngress: *prom
```

## Temporal payload encryption (#906)

agent-runtime, agent-worker, task-scheduler and policy-guard (its `approvalResolved` signal, #946) encrypt every Temporal payload they write (workflow and activity
inputs and results, signals, and failure messages and stack traces) with AES-256-GCM, so task text is not
plaintext in Temporal's database, its backups or the Temporal UI.

- **Key:** Vault path `magnet/temporal/payload-codec`, key `key`, value `<keyId>:<base64 of 32 random bytes>`
  (for example `k1:$(openssl rand -base64 32)`). One value is shared by the four services (each gets it as
  `TEMPORAL_PAYLOAD_KEY`). **You must create it in Vault before upgrading:** the ExternalSecret does not sync
  without it and the pods do not start. A service with `NODE_ENV=production` (policy-guard too) refuses to start without the key,
  and every environment refuses a malformed one. Compose dev mode and `dev:all` leave it unset and stay plaintext;
  Compose production mode (`deploy/compose/production.env`) needs it in the host `.env` and stops those three
  services without it.
- **Key loss = history loss.** Encrypted histories and in-flight workflows cannot be read without the key. Back
  it up with the Temporal database.
  Random 96-bit IVs limit one key to about 2^32 payloads (NIST SP 800-38D), so rotate before a very busy installation
  gets near that.
- **Key rotation (#946):** the value may list up to 8 keys with distinct ids, separated by commas:
  `<newId>:<base64>,<oldId>:<base64>`. The **first** key encrypts, **every** key decrypts (the payload names its key id).
  Rotate in two steps: (1) write `new,old` to Vault and restart agent-runtime, agent-worker, task-scheduler and
  policy-guard **until all four run it** (a service that still holds only `old` cannot read what the others now write
  with `new`, so this is also a short drain window: no running tasks); (2) once no workflow, history or backup you
  still need holds `old`-encrypted payloads, drop `old`. A payload whose key id is not listed fails loudly. Not verified
  on a live Temporal. policy-guard reads only the first key (it only encrypts).
- **Rolling update:** a new pod writes ciphertext that a pod without the codec cannot read, so activities and
  workflow tasks fail until all three services run the new version. Deploy with a brief drain (no running tasks).
- **Reads accept plaintext:** payloads written before the key existed, and policy-guard's `approvalResolved` signal
  (now encrypted by policy-guard when it has the key, #946; plain `json/plain` from a policy-guard without it), are read as they are. An opt-in strict mode (`TEMPORAL_PAYLOAD_STRICT: 'true'`, #946) refuses plaintext on decode in the three TypeScript services; it is off by default because workflows started before the key existed still hold plaintext payloads, and policy-guard must hold the key too (a policy-guard without it sends a plain signal that strict mode rejects). Without strict mode the codec adds confidentiality, not sender authentication:
  a client that can reach the frontend can still inject plaintext signals, starts and activity completions. There
  is no sender authentication either. **Workflow binding (#946 step 6):** a payload whose SDK serialization context names
  a workflow is sealed with the associated data `magnet/v1|<namespace>|<workflowId>` and carries `encryption-aad: wf-v1`
  (client start and signal, worker, policy-guard's `approvalResolved`), so a ciphertext copied from one workflow fails its
  tag check in another. Payloads without the marker (written before this release, or encoded without a context) still
  decode, so an attacker who strips the marker from a payload that was never bound is not stopped; refusing those is a
  later step. **Rollout:** a service of an older version ignores the marker and cannot decode a bound payload, so run
  the new version on agent-runtime, agent-worker, task-scheduler and policy-guard together, with the same brief drain
  as for the key, and expect a rollback to need a drain too. The SDK context API is experimental in the pinned 1.25.0;
  a service-kit test fails if a bump stops passing it. Not verified on a live Temporal.
- **Strict mode: one value, render checks and rollback (#946).** `temporalPayload.strict` (default `false`) is the one
  switch for `TEMPORAL_PAYLOAD_STRICT` on agent-runtime, agent-worker and task-scheduler: the chart writes it into all
  three. An explicit `services.<name>.env.TEMPORAL_PAYLOAD_STRICT` still wins for that one service (use it to stage a flip,
  not to leave a partial state: a strict worker keeps failing the tasks that land on its queue). The render fails when
  strict is on for a service without `TEMPORAL_PAYLOAD_KEY` (the pod would not start), and when it is on for any
  service while an enabled policy-guard has no key (it would send its approval signal as plaintext, strict workers
  would refuse it, and approvals would never resolve). Do not set it before the old plaintext history has drained: the
  counter `temporal_payload_plaintext_decoded_total` must stay at zero for longer than the namespace retention, and no
  workflow started before the release that encrypts everywhere may still be running. **Rollback:** `helm upgrade
--reuse-values --set temporalPayload.strict=false` (or `helm rollback`), then restart the three services; non-strict
  decode accepts both forms. If policy-guard's key is the cause, turn strict off first, then fix the key (the render
  guard blocks a re-flip until the key is present). If an env override is set on a service, remove it or set it to
  `'false'` too. **Upgrading with `--reuse-values`** keeps the per-service `TEMPORAL_PAYLOAD_STRICT: 'false'` entries that
  charts before this change carried as defaults, and they win over `temporalPayload.strict`: the render fails when every
  enabled decoder has one. Remove them with `--set services.<name>.env.TEMPORAL_PAYLOAD_STRICT=null` (Helm 3 deletes the key; Helm 4 keeps a literal `null`, which the chart treats as unset) or upgrade with
  `--reset-then-reuse-values` (Helm 3.14+). Not verified on a live Temporal (whether a workflow task that failed decode retries and recovers).
- **Alerts (#946, optional).** `temporalPayload.alerts.enabled=true` renders a `PrometheusRule` (needs the Prometheus Operator
  CRD; add the label your Prometheus selects rules by under `alerts.labels`, and `alerts.selector` for matchers such as
  `namespace="magnet"`). Which rule renders follows the effective strict setting: with a decoding service not strict,
  `TemporalPayloadPlaintextDecoded` (warning) fires when `temporal_payload_plaintext_decoded_total` rose in
  `plaintextWindow` (the drain gate: strict stays off while it fires); with a service strict, `TemporalPayloadRefused`
  (critical) fires when workflow tasks fail for `refusalFor`, which is how a refused plaintext payload or unknown
  key id shows (an approval that never resolves). **Neither series is exported by the services yet:** the plaintext
  count is only a log line (`temporal.plaintext_payload_decoded`), and `temporal_workflow_task_execution_failed_total` is the
  Temporal SDK worker metric, which the services do not expose either. The rules stay silent until a scrape target
  provides them (rename them under `alerts.metrics.*`); a log-based alert on the two strings `payload is not encrypted
(TEMPORAL_PAYLOAD_STRICT)` and `unknown encryption-key-id` is the alternative. The failed-task series cannot tell a refusal from another failure:
  check the worker logs before rolling back. Rendered and unit-tested only, never loaded into a Prometheus.
- Not encrypted: workflow ids (`task-<taskId>`), workflow and activity type names, task queues, and the
  free-text reasons Temporal stores outside payloads (terminate and cancel reasons, failure messages created by a
  client, which uses the default failure converter; only workers encode failures).

## Temporal frontend mTLS (client certificates)

`temporalTls.enabled=true` (set by `values-selfhost.yaml`, `values-saas.yaml` and the kind smoke overlay; off in the dev defaults) makes the in-cluster Temporal frontend require a client certificate and makes every Temporal client present
one (#906):

- **Server:** the overlays turn on `temporal.server.tls.frontend` and `.internode` (subchart 1.9.0, `requireClientAuth: true`).
  The chart creates the two ExternalSecrets `magnet-temporal-frontend-tls` and `magnet-temporal-internode-tls` from
  the Vault paths `magnet/temporal/frontend-tls` and `magnet/temporal/internode-tls`, each with `tls.crt`, `tls.key`
  and `ca.crt`. **You must create these in Vault** (issue both from a CA the other trusts; the frontend certificate
  needs the SAN `temporal-frontend` (`temporal.server.tls.frontend.serverName`), the internode one `temporal-internode`;
  the internode certificate must be valid for `clientAuth` and `serverAuth`).
- **Clients:** agent-runtime, agent-worker, task-scheduler and policy-guard get `TEMPORAL_TLS_CERT`, `TEMPORAL_TLS_KEY`,
  `TEMPORAL_TLS_CA` (their own `<svc>-tls` mTLS files) and `TEMPORAL_TLS_SERVER_NAME`. The frontend must trust the CA
  that issued the service certificates: put that CA (`bundle.pem` of the services) into the `ca.crt` of
  `magnet/temporal/frontend-tls`, together with the CA that issued the frontend certificate itself (the chart's own
  admin pods present the frontend certificate as their client certificate). Services read the files at start-up; an unreadable file stops the service, it never
  falls back to plaintext.
- **Authorizer (#946):** the overlays run the in-cluster Temporal with the Magnet server image
  (`ghcr.io/scd-24/magnet-temporal-server`, built from `infra/temporal-server` by `deploy/docker/temporal-server.Dockerfile`;
  deploy.yml pins it through `images-values.yaml` as `tag: <sha>@<digest>`). Its claim mapper reads the caller from the
  single SPIFFE URI SAN `spiffe://magnet.local/<service>` of the client certificate, and its authorizer allows only the
  four clients, only in namespace `default`: agent-runtime and agent-worker as workers (Writer, never namespace
  administration), task-scheduler `StartWorkflowExecution` + `DescribeNamespace`, policy-guard `SignalWorkflowExecution`.
  **The internode CA must not trust the service CA:** `internal-frontend` gives every caller system-admin claims and
  uses the internode TLS settings, so any certificate that chains to the internode `ca.crt` is an administrator there
  (the NetworkPolicy is the only other barrier, and kind's default network plugin does not enforce it).
  **Before upgrading into enforce mode** each of the four client `tls.crt` files needs exactly one URI SAN
  `spiffe://<trust domain>/<svc>`: without it the client is denied, workflows stall and no pod crash-loops, so a
  rollout check does not catch it. The chart checks this for you (#1025): in enforce mode a `pre-install,pre-upgrade`
  hook Job (`<release>-temporal-san-check`, hook weight -15, before db-bootstrap and migrate) reads the four
  `magnet/<svc>/tls` `tls.crt` values from Vault through its own hook ExternalSecret, runs
  `files/temporal/check-client-sans.mjs` in the migrator image, and fails the release, naming each client and why
  (missing file, no or two URI SANs, wrong id or trust domain; never the certificate content), before any new pod
  rolls out. The trust domain is `MAGNET_TEMPORAL_TRUST_DOMAIN` on the frontend (default `magnet.local`). It is not
  rendered in `audit` mode, with `temporal.externalAddress`, or with `temporalAuthz.checkClientSans=false`. It checks
  the SAN only, not the chain, validity or key usage. If you are unsure, use `audit` with
  `temporalAuthz.allowAudit=true` for one release instead.
  Every other certificate that chains to the frontend's `ca.crt` (other services, `agent/<id>` SVIDs, a certificate
  with no or two URI SANs, the frontend certificate itself) is denied everything except health and `GetSystemInfo`.
  The mode is `MAGNET_TEMPORAL_AUTHZ_MODE` on the frontend pods (`temporal.server.frontend.additionalEnv`), set to
  `enforce` explicitly in the overlays. **`internal-frontend` is on** (`temporal.server.internal-frontend.enabled`):
  Temporal's own system worker, the admin tools and the namespace job use it (internode certificate, Temporal's own
  claim mapper = system admin), so namespace administration never goes through the public frontend. The render fails
  with TLS on if any Temporal service runs another image (`temporal.server.image`, or a per-service
  `temporal.server.<service>.image` override, which the subchart lets win), internal-frontend is off, or the mode is not `enforce`. `audit`
  (log `Temporal call would be denied`, then allow) renders only with `temporalAuthz.allowAudit=true`: use it for one
  release when an operator-issued certificate set may lack the SPIFFE URI SAN (self-host Vault), check the frontend
  logs for `would-deny` lines of the four clients, then remove both settings. Operator certificates for the four
  clients **must** carry the SAN, or `enforce` denies them (the stalled workflows show as `PermissionDenied`).
  **Trust model:** the frontend `ca.crt` also verifies the frontend itself. If you put the shared service CA there,
  a service certificate with the SAN `temporal-frontend` would pass as the frontend; and without the authorizer
  image (`temporalTls.allowPlaintext` paths, external Temporal) every certificate that chains to it is a full Temporal
  client. Prefer an issuer that only signs the four Temporal clients, and a separate CA for the frontend certificate. In-cluster, the
  frontend NetworkPolicy limits who can reach port 7233; with `temporal.externalAddress` there is no such policy
  and you must restrict the network yourself.
- **Production refuses plaintext:** a service with `NODE_ENV=production` and a `TEMPORAL_ADDRESS` fails the render
  unless `temporalTls.enabled=true` (the check looks at each service's `NODE_ENV`, as for #905); with the in-cluster
  Temporal the render also needs frontend and internode TLS with `requireClientAuth`, no `temporal.server.config.tls`
  override (it can undo them) and the NetworkPolicy. An empty `TEMPORAL_TLS_*` env or a Temporal client without an
  `mtls` block fails the render. The services themselves also refuse a partial `TEMPORAL_TLS_*` set. `temporalTls.allowPlaintext=true` is the explicit opt-out.
  With an external Temporal (`temporal.externalAddress`) the clients still send the certificate; the external
  server's TLS is yours to configure.
- **Kind smoke:** `ci/kind-values.yaml` turns on the in-cluster Temporal with frontend and internode TLS.
  `deploy/ci/seed-vault.sh` seeds `magnet/temporal/{frontend,internode}-tls` from the smoke CA (one CA, so the same
  `ca.crt` is both the client CA and the root CA: fine for a throw-away test, not for production, see the trust
  model above), and `deploy/ci/check-temporal-tls.sh` (infra.yml, "Temporal mTLS handshake") requires a handshake with
  a client certificate to succeed, one without it and a plaintext one to fail, and task-scheduler, agent-runtime and agent-worker (they connect on start-up) not to have ended more than 20 s after the Temporal namespace existed and the public frontend was Ready, and to stay up for 90 s. The refusals only count with
  a connection or TLS error text. infra.yml runs it on a kind cluster. It does not check that the workers decode encrypted histories.
- Not covered: `temporal.web.enabled` (needs `temporal.web.tls`, the render fails otherwise while client auth is on),
  Docker Compose (plaintext, dev), The authorizer is not applied to
  `temporal.externalAddress` (your Temporal runs whatever authorizer you configured).

It only works on a CNI that enforces NetworkPolicy (Calico, Cilium, ...). On one that does not (for example kind's
default `kindnet`), the object is accepted and has no effect. Not covered: egress from the clients, and authorisation on the
frontend (later slices of #906; see the mTLS section above). The Temporal UI (`temporal.web.enabled`, off by default) is a Temporal subchart pod, so
it is allowed to reach the frontend, and the policies do not restrict who can reach the UI itself: keep it off or
restrict it separately (it has no authentication by default). `extraIngress` items must have a `from` (the schema
requires it; a rule without one would open the frontend to everything). Each `from` item must set a `podSelector`, `namespaceSelector` or `ipBlock`: `from: [{}]` is refused at
`helm template`/`lint` (the API server would refuse it as `must specify a peer`). `podSelector: {}` and
`namespaceSelector: {}` stay allowed (valid, match everything); whether to block or warn on them is open (#917).

## Admin emails

`services.platform-api.env.MAGNET_ADMIN_EMAILS` and `services.agent-registry.env.MAGNET_ADMIN_EMAILS` take a
comma-separated, case-insensitive list of admin emails. The default is empty, which renders no variable and
means no admins; installs that never set it keep booting.

## License key

`MAGNET_LICENSE_KEY` (#977) is read by platform-api from Vault `magnet/platform-api/license`, key `license_key`, through an
`optional: true` `secretEnv` entry: the Deployment carries a `secretKeyRef`, never the key itself (so it is not in the pod
spec or the Helm release Secret). `services.platform-api.env.MAGNET_LICENSE_KEY` is refused by the values schema. The entry
is optional: without the Vault key the pod starts, and the instance runs in its 30-day trial, then `unregistered`. It is
synced by its own ExternalSecret, `<release>-platform-api-env-optional`, so a missing entry cannot fail `DATABASE_URL` and
the other secrets. To add a key: write it to Vault, then wait up to `secrets.refreshInterval` and restart platform-api (a
`secretKeyRef` is read at pod start). Compose reads `MAGNET_LICENSE_KEY` from `.env`.

**Database role for the key saved in Settings (migration 0246).** platform-api reads and writes that key (the Settings
page, `PUT /v1/admin/license`) as the `NOLOGIN` role `platform_api_license`, through `SET LOCAL ROLE`. Migration 0246
grants it to the login `magnet_platform_api` when that login exists when `migrate` runs. With `dbBootstrap.enabled`, the
`db-bootstrap` Job (weight -10) creates that login before `migrate` (weight 0), so nothing more is needed. If you
provision the login yourself under another name, grant it once (as a superuser or the role's admin):
`GRANT platform_api_license TO <platform-api login> WITH INHERIT FALSE, SET TRUE;`. Check with
`select pg_has_role('<platform-api login>', 'platform_api_license', 'SET')`. Without it only the Settings path breaks:
`GET /v1/me` leaves `license` out and the save answers 500; a key from Vault (above) still works. See
`docs/release-notes.md` (#977 slice E).

**Database role for the account erasure request (migration 0310).** `POST`, `GET` and `DELETE /v1/account/erasure` (#1430 E2) run as the `NOLOGIN` role `platform_api_erasure`, through `SET LOCAL ROLE`. Migration 0310 grants it to the login `magnet_platform_api` when that login exists when `migrate` runs. With `dbBootstrap.enabled`, the `db-bootstrap` Job (weight -10) creates that login before `migrate` (weight 0), so nothing more is needed. If you provision the login yourself under another name, grant it once (as a superuser or the role's admin): `GRANT platform_api_erasure TO <platform-api login> WITH INHERIT FALSE, SET TRUE;`. Check with `select pg_has_role('<platform-api login>', 'platform_api_erasure', 'SET')`. Without it the three routes answer 503 `erasure_unavailable` and write nothing; nothing else breaks. This slice only records the request: it deletes and disables nothing.

**Database role for deleting an agent's shared folder (migrations 0026 and 0027).** Permanent agent delete (`DELETE /v1/agents/:id/permanent`) releases the agent's own shared folder as the `NOLOGIN` role `platform_api_files`, through `SET LOCAL ROLE` (#1430). Migration 0027 grants it to the login `magnet_platform_api` when that login exists when `migrate` runs; with `dbBootstrap.enabled` the `db-bootstrap` Job creates that login before `migrate`, so nothing more is needed. If you provision the login yourself under another name, grant it once (as a superuser or the role's admin): `GRANT platform_api_files TO <platform-api login> WITH INHERIT FALSE, SET TRUE;`. Check with `select pg_has_role('<platform-api login>', 'platform_api_files', 'SET')`. Without it, permanent agent delete answers 5xx (`agent_cleanup_failed`) before the agent is purged, so nothing is half-done and the call can be retried after the grant; shared-file uploads and deletes through the web are not affected, because their own pool sets that role on connect.

**Database role for the daily usage report (migration 0248).** The same applies to `platform_api_usage_report`: grant it
with `GRANT platform_api_usage_report TO <platform-api login> WITH INHERIT FALSE, SET TRUE;` when the login is not
`magnet_platform_api`. The report is off unless `MAGNET_LICENSE_HEARTBEAT_URL` is set, and the chart never sets it (a test
fails if a values file does). Set it only after the privacy notice is published and the lawyer has confirmed the basis.
See `docs/release-notes.md` (#977 slice F2b).

**License server URL (lease call).** `MAGNET_LICENSE_SERVER_URL` is empty in the chart, and a test fails if a deploy file sets it. Setting it sends the license key and the instance ID to that server about every 24 hours, and the server sees the source IP address. Set it only after the privacy notice is published and names this call. See `docs/license.md` ("What the license server sees").

## Hook order

1. Hook ExternalSecrets (weight -20)
2. `db-bootstrap` Job (weight -10)
3. `migrate` Job (weight 0)
4. `keycloak-realm-security` Job (post-install,post-upgrade, only with `keycloak.enabled`): applies the realm lockout and password policy to an existing realm (see below)
5. Post-delete uninstall cleanup (ServiceAccount/Role/RoleBinding weight -5, Job weight 0)

## Realm security hook

Keycloak's `--import-realm` skips a realm that already exists, so the brute-force lockout and password
policy in `infra/keycloak/magnet-realm.json` would reach fresh installs only. With `keycloak.enabled`
and `realmSecurity.enabled` (both default true) a post-install/post-upgrade hook Job
(`<release>-keycloak-realm-security`) runs `infra/keycloak-upgrade/apply-realm-security.sh` through
`apply-realm-security-retry.sh` (copies under `files/keycloak`, kept byte-identical by a test). It uses
the Keycloak image (`realmSecurity.image`, same tag as `keycloak.image.tag`), reaches Keycloak at
`realmSecurity.keycloakUrl` (default `http://keycloak-http/auth`, see "Switching the hook to https") and reads the admin credentials from the `magnet-keycloak-admin` Secret as
environment variables, never as arguments.

- It hardens the `magnet` realm AND the `master` realm (#933; Keycloak creates `master` itself and it holds
  the admin accounts): the same lockout (5 failures, temporary, wait up to 15 minutes, never permanent) and
  password policy (`length(12) and notUsername and notEmail`). Both realms are read before either is
  changed: if one is stricter (exit 3) or unreadable (exit 4), neither is changed. The password policy only
  applies to passwords set after the Job ran; an existing short admin password stays valid until changed.
  A stranger can pause the admin login for up to 15 minutes by guessing wrongly (the accepted trade-off;
  the realm is not locked permanently). `KC_REALMS` (space-separated) overrides the realm list when you run the
  script by hand.
- Exit 1 (Keycloak not ready yet, realm not found) is retried for 20 minutes (longer than the 15-minute admin lockout, #933).
- Exit 3 (the realm is stricter than the script's values) and 4 (the realm's values cannot be read)
  change nothing and fail the Job, and so the install/upgrade. The failed Job is kept: read its logs with
  `kubectl logs job/<release>-keycloak-realm-security -n <namespace>`.
- A wrong `magnet-keycloak-admin` credential most likely also exits 1, so the Job retries it up to 240
  times (failed master-realm logins). Once the master realm has the lockout (after the first run of this
  Job), those failures also lock the admin user out for up to 15 minutes, and a later upgrade with a stale
  Secret keeps it locked while the Job retries. Fix the Secret first. The Job's retry window
  (240 attempts 5 s apart, 20 minutes; Compose: the same default) is longer than the lockout (up to 15 minutes), so with
  the right Secret the Job outlasts a lock someone else started. A wrong Secret still fails it, after the window. To
  skip the wait, clear the lock in the admin console (Users, the admin user). Someone who keeps failing the admin
  login as each lock expires can still keep the Job failing, so keep the `master` realm login off the public network
  (the chart's ingress routes only `/auth/realms/magnet` and `/auth/resources`; see below). Making the Job tell a lockout from "not ready" is open on #933.
- By default (`keycloakTls.enabled=false`) the Job sends the admin password to `http://keycloak-http/auth` over the pod
  network in plain HTTP. Set `keycloakTls.enabled=true` and it uses an https listener and a CA it trusts instead
  (next section). Otherwise use a mesh or a trusted cluster network, or set `realmSecurity.enabled=false` and run the
  script inside the Keycloak pod.
- The Job can retry for 20 minutes (`activeDeadlineSeconds` 1500) but `helm install/upgrade` waits
  5 minutes for a hook by default: pass `--timeout 25m` on a slow first install or while the admin is locked. With `--atomic`, a
  refused realm (exit 3) rolls the upgrade back.
- To accept a deliberate weakening, run the script by hand with `--force` (see [Upgrading](../../../docs/self-hosting.md#existing-keycloak-compose-and-helm)). To skip
  the hook, set `realmSecurity.enabled=false`.

### Open sign-up (#819)

The imported `magnet` realm has self-registration open (`registrationAllowed: true`,
`files/keycloak/magnet-realm.json`), and the chart has no sign-up gate: the hook above runs without
`--check-signup-only`, so it does not read or change this setting. What limits the effect:

- A new account is `pending` and platform-api refuses it until an admin approves it.
- Admin rights need a verified email (`email_verified: true`). A self-registered user cannot get that while the
  realm's `verifyEmail` is off.

So open sign-up costs account spam, pending-user noise and a larger Keycloak attack surface; it does not give
access. **Do not expose the ingress (Keycloak or the web app) to the public internet while sign-up is open.**
(Compose refuses this: its proxy overlay checks the live realm. Helm has no such check.) To close it, turn off
"User registration" in the `magnet` realm's Login settings in the admin console (there is no chart value for it). To check the live realm before going public, run
`infra/keycloak-upgrade/apply-realm-security.sh --check-signup-only` by hand (it changes nothing and exits 5
when a realm has sign-up open).

### Keycloak TLS listener and the https hook (#919, #933)

`keycloakTls.enabled` (default `false`) turns on, in one switch:

- **An https listener on Keycloak (8443)**, next to the plain HTTP one (8080). The certificate is the Secret
  `magnet-keycloak-tls` (keys `tls.crt`, `tls.key`, `ca.crt`), an ExternalSecret from Vault `magnet/keycloak/tls`
  (`templates/externalsecrets-deps.yaml`). The subchart gets `KC_HTTPS_CERTIFICATE_FILE`/`_KEY_FILE` from the ConfigMap
  `magnet-keycloak-tls-env` and mounts the Secret at `/etc/keycloak-tls` (an optional volume: with the Secret missing
  Keycloak refuses to start, it does not serve without the certificate). `KC_HTTP_MANAGEMENT_SCHEME=http` keeps the
  health port 9000 on plain HTTP, because the subchart's kubelet probes use HTTP and the management interface would
  otherwise inherit TLS. The `keycloak-http` Service already exposes 8443.
- **The hook on https.** `KC_URL` becomes `https://<keycloak.fullnameOverride>-http.<namespace>.svc:8443<relativePath>`
  (`https://keycloak-http.magnet.svc:8443/auth`). The certificate must therefore carry the SAN
  `<fullname>-http.<namespace>.svc` (add `<fullname>-http` and `.svc.cluster.local` if you use them). The Job mounts only
  `ca.crt` from the Secret (never the key) and passes it as `KC_CA_FILE`: `apply-realm-security.sh` imports it with
  `keytool` into a throw-away PKCS12 truststore and gives that to `kcadm.sh` (`--truststore`, password through `KC_CLI_TRUSTSTORE_PASSWORD`), so the admin password goes only
  to a server that proves its name under that CA. An unreadable or unusable CA exits 2 (final, not retried). There is no
  switch to skip verification. `realmSecurity.keycloakUrl` still overrides the URL, but with `keycloakTls.enabled` the
  chart refuses a value that is not https.
- **The NetworkPolicy** allows the hook on 8443 only and drops it from the HTTP-port rule, so the Job cannot fall back to
  plain HTTP. The ingress controller and the OIDC clients stay on the HTTP port (8080).

What this does not do: the plain HTTP listener stays on (the ingress controller and the services' `OIDC_ISSUER`
`http://keycloak-http/...` still use it; moving them to https needs the services to trust the CA, a separate change,
#905/#915); it does not rotate the certificate (Keycloak re-reads the files hourly, ExternalSecret refreshes with
`secrets.refreshInterval`); a pod with access to the Secret or to Vault can read the key.

`helm install`/`upgrade` prints a WARNING in NOTES.txt while `keycloak.enabled` and `keycloakTls.enabled=false`. It is a warning, not a refusal: a refusal (a `keycloakTls.allowPlaintext` opt-out defaulting to false) would fail the default self-host render, which has no TLS Secret to point at (#919).

Without `keycloakTls.enabled` the table below applies: `realmSecurity.keycloakUrl` is the one value that sets `KC_URL`.

| `realmSecurity.keycloakUrl`        | `KC_URL` in the Job                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `''` (default)                     | `http://<keycloak.fullnameOverride>-http<keycloak.http.relativePath>`, i.e. `http://keycloak-http/auth` (`https://...:8443/...` with `keycloakTls.enabled`) |
| `https://keycloak.magnet.svc/auth` | that URL, with one trailing `/` removed                                                                                                                     |

The value must be a full `http(s)` URL including the `/auth` path, without query, fragment or credentials (the schema
refuses anything else). Use an in-cluster address, not the public host: the Job logs in to the `master` realm and calls
the admin API, which the public ingress deliberately does not route (#930). With your own https endpoint and no
`keycloakTls`, the Job still has no `KC_CA_FILE`, so the certificate must be publicly trusted by the image's Java.

**Compose** does the same without a switch: `tls-init` issues `keycloak/tls.crt|tls.key|ca.crt` from the dev CA (SAN
`keycloak`, `localhost`, `127.0.0.1`), Keycloak serves it on 8443 (not published to the host) and the
`keycloak-realm-security` one-shot uses `https://keycloak:8443` with only `ca.crt` mounted. Port 8080 stays for the services
and the host.

Not verified: no Keycloak, `kcadm.sh`, `keytool` or cluster was run. Only the rendered Job, ConfigMap, ExternalSecret,
NetworkPolicy and Compose file, and the script against a fake `keytool`/`kcadm`, are checked by tests. Whether Keycloak
26.8.2 accepts `KC_HTTP_MANAGEMENT_SCHEME`/`KC_HTTPS_CERTIFICATE_*` as set here, whether `kcadm.sh config credentials`
takes `--truststore` with the password in `KC_CLI_TRUSTSTORE_PASSWORD` as the script passes them (read in the Keycloak source, not run), whether the Keycloak image has `keytool` on its PATH, and
the TLS handshake itself are unconfirmed.

## Keycloak on the public ingress (#930)

With `ingress.enabled` and `keycloak.enabled` the public host routes only `/auth/realms/magnet` (login, OIDC
discovery, token, JWKS, account console) and `/auth/resources` (the static assets those pages load) to
Keycloak. The admin console and admin REST API (`/auth/admin/...`), the `master` realm
(`/auth/realms/master/...`), the welcome page and the rest of `/auth` have no route; they fall through to the
web-app. Reach the admin console with `kubectl -n <ns> port-forward svc/keycloak-http 8080:80` and
`http://localhost:8080/auth/admin`. The allow-list needs the controller to match a Prefix path by whole segments and
to refuse `%2F` in a path. On Traefik that is not the default: set `providers.kubernetesIngress.strictPrefixMatching=true`
and `ports.websecure.http.encodedCharacters.allowEncodedSlash=false` (and `allowEncodedBackSlash=false`); the tofu
cluster module does. Traefik also sanitises the path by default (`entryPoints.<name>.http.sanitizePath`, default
`true`: it resolves `.` and `..` segments and collapses `//`) and, per the Traefik docs, passes the sanitised path on;
that was read in the docs, not tested against a cluster here. The retired ingress-nginx behaved differently (it decoded
and normalised the path before matching but forwarded the original URI to Keycloak), so do not carry its assumptions
over. `ingress.keycloak.exposeAdmin=true` restores the old route for the whole
`/auth` prefix (not recommended). `infra/helm-ingress-keycloak.test.ts` renders the SaaS values and checks both
lists. Not covered: this is an ingress route filter, not a Keycloak setting. Unless `keycloak.hostnameAdmin` is set
(next section; even then Keycloak still answers `/auth/admin` on the public URL), the admin console is served on
the public hostname by Keycloak itself, so anything else that reaches the Keycloak
Service (another ingress or a LoadBalancer you add, a mesh gateway) can still reach it; the Keycloak NetworkPolicy
(next section) narrows who can connect, not which path. The `master` realm gets the same brute-force lockout and password policy as `magnet` from the
realm security hook (see "Realm security hook"); it is only reachable through the port-forward now. If `keycloak.externalUrl` points at another host, that host's own routing
is yours to restrict.

## Keycloak admin console URL (`--hostname-admin`, #933)

The chart renders `ConfigMap/magnet-keycloak-hostname` (`templates/keycloak-hostname-configmap.yaml`) that the
Keycloak subchart reads through `extraEnvFrom` (optional reference). It renders whenever Keycloak is enabled and a
public URL is known (`keycloak.externalUrl`, else the ingress host), so Keycloak builds its issuer and e-mail links
from that URL only, not from the `Host` header (#231). With no public URL, no `keycloak.hostnameAdmin` and no
`keycloak.proxyTrustedAddresses` nothing is rendered and Keycloak resolves the host dynamically as before (for example
a self-host install without an ingress). `keycloak.hostnameAdmin` is opt-in (default empty): set it to a non-public
URL, normally `http://localhost:8080/auth` (the `kubectl -n <ns> port-forward svc/keycloak-http 8080:80` of the
section above).

| Variable                          | Value                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| `KC_HOSTNAME`                     | the public URL incl. `/auth`: `keycloak.externalUrl`, else `<scheme>://<ingress.host>/auth` |
| `KC_HOSTNAME_ADMIN`               | `keycloak.hostnameAdmin`, only when set                                                     |
| `KC_HOSTNAME_BACKCHANNEL_DYNAMIC` | `true`, so the services keep calling `http://keycloak-http/auth` in the cluster             |
| `KC_PROXY_TRUSTED_ADDRESSES`      | `keycloak.proxyTrustedAddresses`, only when set                                             |

`keycloak.proxyTrustedAddresses` (default empty) is a comma-separated list of IPv4 or IPv6 addresses or CIDRs, for
example `10.42.0.0/16`. Keycloak then honours `X-Forwarded-*` only from those peers. Set it to the pod range of your
ingress controller: the chart does not know it (it depends on the cluster's CNI), so `values-saas.yaml` leaves it
empty on purpose: that file is provider-neutral and is applied to a cluster whose pod range it cannot read, and a
wrong range makes Keycloak ignore the `X-Forwarded-*` headers of the real ingress controller. Where
the pod range comes from for the clusters of `infra/tofu`, read from the code and not checked on a running cluster:

| Provider (`infra/tofu/providers`) | Pods of the Traefik ingress controller get an address from                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `aws` (staging and prod)          | the private subnets of the VPC (VPC CNI): `cidrsubnet(vpc_cidr, 4, i)`, by default `10.20.0.0/20` and `10.20.16.0/20`, or the whole `vpc_cidr` |
| `gcp`                             | the cluster's pod range, which `ip_allocation_policy {}` lets GKE choose: read it with `gcloud container clusters describe`                    |
| `hetzner` (k3s)                   | the k3s default cluster CIDR `10.42.0.0/16`, unless the install line sets `--cluster-cidr`                                                     |

Pass it at deploy time, for example `--set-string 'keycloak.proxyTrustedAddresses=10.20.0.0/20\,10.20.16.0/20'` on the `helm upgrade`
of `.github/workflows/deploy.yml`, which does not set it today. The comma between the two ranges is escaped with `\`
because Helm splits `--set` values on commas.

While it is empty Keycloak trusts the headers from any peer that can reach it, which the Keycloak
NetworkPolicy limits to the ingress controller. The render fails on an entry that is not an IP address or CIDR
(`*`, a host name, a range over 32 or 128 bits, an empty entry). Whether Keycloak 26 honours the variable was read
in its documentation, not run against a cluster here.

Keycloak 26 (hostname v2) then advertises the admin console and Admin REST API (`adminBaseUrl`, the console's
redirect and logout URLs) on the admin URL, and the public URL for everything else. The render fails when the admin
URL is not a full `http(s)` URL (DNS name or IPv4 host, no credentials, query or fragment; IPv6 literals are refused), does not end in `keycloak.http.relativePath` (`/auth`), equals the public URL, shares a host with `ingress.host`, `ingress.apiHost`,
`ingress.eventsHost` or `keycloak.externalUrl`, or when there is no public URL to put in `KC_HOSTNAME` (Keycloak
refuses `KC_HOSTNAME_ADMIN` without a full-URL `KC_HOSTNAME`). The Keycloak pods read the ConfigMap at start:
`kubectl -n <ns> rollout restart statefulset/keycloak` after a change.

**One manual step before you enable it.** The admin console logs in against the frontend URL, so with only the
settings above the master-realm login would go to the public host, which has no route to it (#930). Keycloak lets a
realm override its frontend URL; set it on the `master` realm to the admin URL, from inside the pod (the admin
credentials are already in its environment):

```sh
kubectl -n <ns> exec statefulset/keycloak -- sh -c '/opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080/auth --realm master --user "$KEYCLOAK_ADMIN" --password "$KEYCLOAK_ADMIN_PASSWORD" \
  && /opt/keycloak/bin/kcadm.sh update realms/master -s attributes.frontendUrl=http://localhost:8080/auth'
```

(The password is visible in the process list inside the pod while that one-off command runs.) Set `keycloak.hostnameAdmin` and upgrade, restart Keycloak, port-forward and open `http://localhost:8080/auth/admin`.
To undo: remove the attribute (`-s attributes.frontendUrl=`) before you unset `keycloak.hostnameAdmin`.
Why it is not the default yet: that step is not automated, and nothing here has run against a live Keycloak (see
"Not covered").

Not covered: this is where Keycloak advertises the console, not an access control. The Keycloak guide says
`hostname-admin` does not stop the Admin REST API being reached through the frontend URL; the ingress allow-list (#930)
and the NetworkPolicy do that job. Compose has no ingress: the Keycloak port is bound to loopback
(`MAGNET_BIND_ADDR`) and `KC_HOSTNAME_ADMIN` in the host `.env` is passed through (`.env.example`); a TLS proxy
you add in front must publish only `/realms/magnet` and `/resources`. Checked by `infra/helm-keycloak-hostname-admin.test.ts`
(renders only).

## OIDC issuer must be https in production (#905)

With `NODE_ENV=production` (the SaaS and self-host overlays) policy-guard, platform-api and event-ingestion
refuse to start when `OIDC_ISSUER`, `OIDC_DISCOVERY_URL` or `OIDC_JWKS_URL` is not `https://`, because they
fetch discovery and signing keys from it and a plain-HTTP response can be spoofed from inside the cluster.
The chart fails the render the same way for any service with `NODE_ENV=production`, naming the service and
the rendered URL. The issuer is, in order: `keycloak.externalUrl` + `/realms/magnet`; else
`<scheme>://<ingress.host>/auth/realms/magnet` (https needs `ingress.tls.enabled=true`); else the in-cluster
`http://keycloak-http/...`, which production refuses. So a self-host install without an ingress host must set
`keycloak.externalUrl` to an https URL (for example `--set keycloak.externalUrl=https://sso.example.com/auth`).
To accept plaintext on purpose (not recommended), set `services.<name>.env.OIDC_ALLOW_INSECURE_HTTP: "1"` on each
of those services; any other value is not an opt-in. Without `NODE_ENV=production` (default values, kind) nothing
changes.
`OIDC_ISSUER`, `OIDC_DISCOVERY_URL` or `OIDC_JWKS_URL` in `services.<name>.secretEnv` of such a service fails the render too
(#918): the secret's value is not known at render time, so the chart cannot check it. Put the URL in `env` (checked), or set
`OIDC_ALLOW_INSECURE_HTTP: "1"` to accept an unchecked secret (the service still refuses a non-https URL at startup).
Not covered: the realm-security hook Job talks to `http://keycloak-http/auth` unless `keycloakTls.enabled=true` (see "Keycloak TLS listener and the https hook"; the `keycloakTls.enabled=true` NetworkPolicy allows it on 8443 only).

## Cleanup

The post-delete hook removes the release's ExternalSecrets and Secrets on `helm uninstall`. It is
on by default (`cleanup.enabled=true`) and runs a `kubectl` image, configured with:

| Key                        | Default                                                                   |
| -------------------------- | ------------------------------------------------------------------------- |
| `cleanup.image.repository` | `registry.k8s.io/kubectl`                                                 |
| `cleanup.image.tag`        | `v1.35.10`                                                                |
| `cleanup.image.digest`     | `sha256:4e1d541a3d62f74637974e4c71f3cea91b9a36ffd059ab45e355648898783837` |
| `cleanup.image.pullPolicy` | `IfNotPresent`                                                            |

`global.imageRegistry`, when set, is put in front of the repository. Air-gapped clusters that
cannot pull `registry.k8s.io` should mirror the image (set the keys above or
`global.imageRegistry`) or set `cleanup.enabled=false`; Secrets are then not removed on uninstall.

If the hook fails, remove its objects and any hook secrets manually:

```sh
kubectl delete job,rolebinding,role,serviceaccount <release>-uninstall-cleanup -n <namespace> --ignore-not-found
kubectl delete externalsecret,secret <release>-migrate-env <release>-db-bootstrap-env -n <namespace> --ignore-not-found
```

Hook object names are cut to 63 characters for long release names: the release name is truncated
to 45 characters and any trailing `-` is dropped before the `-uninstall-cleanup` suffix is added
(NOTES.txt prints the exact name at install time).

Every other release-prefixed object name (`<release>-<service>-env`, `-tls`, `-files-<i>`, the
`-migrate`/`-db-bootstrap` Jobs and their `-env` ExternalSecrets) goes through the shared helper
`magnet.releaseScopedName`: the release name is truncated to `62 - len(suffix)` chars and trailing
`-`/`.` characters are dropped, so the full name is at most 63 chars and stays a valid DNS name. Suffixes longer than 40
chars fail the render; service names are limited to 32 chars (lowercase alphanumerics and `-`, not
ending in `-`) by the schemas. Caveat: two releases in one namespace that share a long prefix could
collide after truncation, so install one release per namespace.

**Upgrading:** a name is truncated only when the release name is longer than `62 - len(suffix)`. With
the shipped services the longest suffix is `policy-guard-files-0` (20 chars, so releases longer than
42 chars are cut), then `channel-gateway-env`/`event-ingestion-env` (19, so 43), down to
`db-bootstrap-env` and `policy-guard-tls` (16, so 46). Helm caps release names at 53 chars, so
releases of 43-53 chars can get different object names on `helm upgrade`. Delete the stale old-named
ExternalSecrets/Secrets (and any leftover hook Jobs) after upgrading, or use a release name of at
most 42 chars, which never truncates.

## Upgrading an existing release: NULL-action grants (#832, #837)

Since #832 a non-deny grant with a NULL `actions` list blocks every action of its tool
(`action_not_granted`). Before policy-guard serves traffic on an existing database (and after any
restore of an older backup), run `infra/policy-upgrade/check-null-grant-actions.sql` as the Postgres
admin role, after the migrator Job: `psql -X -v ON_ERROR_STOP=1 -d magnet -f infra/policy-upgrade/check-null-grant-actions.sql`
(admin login in `PGHOST`/`PGUSER`, password from `~/.pgpass`, `PGSSLMODE=verify-full` for a remote
server). It only reads. Exit 0 means the upgrade may proceed; otherwise it lists the tools to fix.
The chart does not run it for you. At run time the Guard logs a `WARN` record with
`event: "policy.grant_actions_null"` (at most one per minute per pod); route that event to your
alerting. The chart ships no log or alert pipeline. Details:
`services/policy-guard/README.md#grants-without-an-action-list`.

Before a release that changes `FIRST_PARTY_ACTION_RENAMES` or removes a seed action, also run
`db/checks/stored-first-party-actions.sql` (and `db/checks/stored-tool-actions.sql`, #861) the same way, as an
admin role that bypasses row-level security: `psql -X -v ON_ERROR_STOP=1 -d magnet -f db/checks/stored-first-party-actions.sql`.
They only read and must return no rows; a row is a stored agent spec naming an action that no longer exists
(#841, #861). The chart does not run them. See `db/checks/README.md`.

## Destination gate

Helm installs run the Policy Guard with `GATE_MODE=enforce` and the Egress Proxy with
`EGRESS_VM_GATE_MODE=enforce`. Those two VM-gate values are copied from one `vmGateMode` key in
`deploy/services.yaml`, so a generated chart cannot set them differently. `GATE_MODE` is the
destination gate for every tool call, not only VM traffic. It also lifts tainted handoffs and
tainted reversible writes to a host the gate has already allowed.

What changes on upgrade from a cluster that left the gate off:

- A connector, HTTP tool or other call to a host that is not on the user's allow list, and not
  covered by a live run grant, asks. The card is the Guard's; nothing is sent until it is approved.
- VM connects to a new public host ask the same way (`approval_required`) instead of connecting.
- Package installs from the guest still use `EGRESS_VM_SYSTEM_ALLOWLIST` (default `deb.debian.org,deb.nodesource.com`).
- Dependency installs through the `registries` path use `EGRESS_VM_REGISTRY_ALLOWLIST` (default `registry.npmjs.org,registry.yarnpkg.com,crates.io,index.crates.io,static.crates.io,pypi.org,files.pythonhosted.org,proxy.golang.org,sum.golang.org`).
- Roll the agent VM image out before or together with the services of this release. Image versions are git shas, so no minimum-version check exists; on an older VM the new exec options and `run_job` answer `vm_image_outdated` until the computer restarts.
  Other hosts the agents already use need allow-list rows before unattended or routine runs, or
  those runs are refused with no card.

Seed the allow list for the hosts you intend to keep reaching, then upgrade. A tainted computer
write (including `exec`) stays allowed only while both modes are `enforce`; if either is `shadow`
or `off`, that write asks.

Docker Compose enforces the same way by default.

Helm and Compose also run the Guard with `ROUTINE_GRANT_MODE=shadow` (#860 S1; Compose as `${ROUTINE_GRANT_MODE:-shadow}`): it logs `routine grant would refuse` for an unattended routine's `exec`, `run_job` and `start_program` and decides as before. The code default stays `off`. Rollback = set `services.policy-guard.env.ROUTINE_GRANT_MODE` to `off` (Compose: `ROUTINE_GRANT_MODE=off` in `.env`) and upgrade. `gen-deploy` fails on a value other than `off`, `shadow` or `enforce`.

Rollback is an overlay, not a chart default. Set `services.policy-guard.env.GATE_MODE` and
`services.egress-proxy.env.EGRESS_VM_GATE_MODE` to the same mode (`shadow`, or `off`) and upgrade.
In production (`NODE_ENV=production`, set by the saas and self-host overlays) the Guard also refuses to start with `GATE_MODE` `off` unless `GATE_MODE_ALLOW_OFF` is exactly `1` in the same overlay (`services.policy-guard.env`); `shadow` needs nothing extra.
Override both. Production (`NODE_ENV=production` on the proxy in the saas and self-host overlays)
refuses to start when the VM gate is `off` and `GUARD_URL` is set and non-empty, whatever
`EGRESS_VM_GATE_ALLOW_OFF` says. The chart sets `GUARD_URL` for the proxy, so use `shadow` for a
production rollback. `off` in production needs the Guard URL removed from the proxy as well; that
proxy then has no dev rules and observes no pushes. Without a Guard URL, `off` also needs
`EGRESS_VM_GATE_ALLOW_OFF` exactly `1`. `off` is the one setting that turns the dev rules off.

`NATIVE_DEVELOPMENT` is `'true'` in `services.platform-api.env`, `services.agent-runtime.env`,
`services.agent-worker.env` and `services.memory-engine.env`; no other service reads it, and an
unset value is off.

## Private hosts and private CA

Both settings are off by default. Do not set the `*_CA_CERTS` variables by hand: the chart sets them when a CA file is supplied.

- `services.egress-proxy.env.EGRESS_VM_PRIVATE_HOST_ALLOWLIST`: comma-separated exact lowercase `host:port` entries that the guest-VM listener may reach when they resolve to a private address. Empty means none. Matching is exact: no wildcard, and another port or the IP literal is not opened.
- CA file for `services.egress-proxy` and `services.computer-runtime`: create a ConfigMap holding a PEM file of CA certificates, then set `optionalCaFile.configMap` to its name and `optionalCaFile.key` to the key that holds the file. The chart mounts it read-only at `/var/run/magnet/extra-ca/ca.pem` and sets `EGRESS_EXTRA_CA_CERTS` or `COMPUTER_VM_EXTRA_CA_CERTS` to that path. An empty `configMap` means off. The ConfigMap holds certificates only, never a private key.

```yaml
services:
  egress-proxy:
    env:
      EGRESS_VM_PRIVATE_HOST_ALLOWLIST: magnet.home.arpa:443
    optionalCaFile:
      configMap: home-ca
      key: rootCA.pem
```

## Vault address and CA (#819)

Three services call Vault: model-gateway, oauth-broker and egress-proxy. They send their token and every
credential over `VAULT_ADDR`, which the chart takes from `secrets.vaultAddr` (default `https://vault:8210`,
a placeholder: set your real Vault).

- **https is required in production.** When any enabled service runs with `NODE_ENV=production` (the SaaS
  and self-host overlays do), the render fails if `secrets.vaultAddr`, or the `VAULT_ADDR` a Vault client
  really gets (for example a per-service `services.<svc>.env.VAULT_ADDR`), is not `https://`. Without
  `NODE_ENV=production` (the kind smoke overlay) `http://` still renders. The deploy workflow's
  `--set secrets.vaultAddr=<https URL>` is accepted.
- **Private-CA Vault.** Set `secrets.vaultCaConfigMap` to an existing ConfigMap (same namespace) holding a PEM
  file of CA certificates, and `secrets.vaultCaKey` to its key (default `ca.crt`). The chart mounts it
  read-only at `/var/run/magnet/vault-ca/ca.pem` in the three Vault clients only and sets `VAULT_CACERT` for
  egress-proxy and oauth-broker (their Vault client then trusts only that file) and `NODE_EXTRA_CA_CERTS`
  for model-gateway (Node's `fetch` has no per-call CA, so that CA is also trusted for the provider APIs it
  calls). An env value you set yourself for that variable wins. Empty (the default) means off. The
  ConfigMap holds certificates only, never a private key.

```yaml
secrets:
  vaultAddr: https://vault.example.com:8200
  vaultCaConfigMap: vault-ca
  vaultCaKey: ca.crt
```

## Database CA and `verify-full` (PQC-5e, opt-in)

Off by default: with `database.tls.caSecret` empty the chart renders exactly what it rendered before this option
existed. The chart cannot see or change what a database URL says, so this option only delivers the CA file; the
operator turns on verification in the URLs.

1. Create a Secret in the release namespace with the PEM CA of the database server under the key `ca.crt`
   (certificates only, never a private key), and set `database.tls.caSecret` to its name.
2. The chart then mounts that key read-only at `/var/run/magnet/db-ca/ca.crt` in every service that reads
   `DATABASE_URL` from `secretEnv` (the sqlx and `pg` clients), in the `migrate` hook Job, and in the `db-bootstrap`
   hook Job. The `db-bootstrap` Job also gets `PGSSLMODE=verify-full` and `PGSSLROOTCERT=/var/run/magnet/db-ca/ca.crt`.
   A Secret that does not exist leaves the pods in `ContainerCreating`, so create it first. The hook Jobs
   (`db-bootstrap`, `migrate`) mount it too, so a missing Secret also blocks `helm upgrade` at those Jobs.
   **The `db-bootstrap` host must be on the server certificate.** With `verify-full` the `db-bootstrap` Job checks
   the name it connects to (`PGHOST`: `dbBootstrap.host`, default `magnet-pg-rw.magnet-data.svc`; when that value
   is empty, the `host` key of the admin Vault entry) against the database server certificate. If that exact name
   is not on the certificate, the `db-bootstrap` pre-upgrade hook fails and the whole `helm upgrade` stops. Check
   the certificate names before you set `database.tls.caSecret`.
3. In Vault, add `?sslmode=verify-full&sslrootcert=/var/run/magnet/db-ca/ca.crt` to each `magnet/<svc>/db`
   `database_url` (and `magnet/migrator/db`; use `&` if the URL already has a query). The host in the URL must be
   the name on the server certificate, because `verify-full` checks it. Services re-read the Secret only at
   start: restart them after the change. The chart writes no Vault path and no URL.
4. To go back: set the URLs without the two parameters, then unset `database.tls.caSecret`.

```yaml
database:
  tls:
    caSecret: pg-ca
```

Where the CA comes from depends on the database. **ASSUMPTION: not verified by the team:** for Amazon RDS, the
RDS CA bundle for your region; for CloudNativePG, the `<cluster>-ca` Secret that the operator creates; for Cloud
SQL, the instance's server CA certificate. This section says nothing about which TLS key-exchange groups any of
them negotiates. A render with the option set was tested; a `helm upgrade` against a real cluster was not.

## Computer driver guard (#860)

`computer.vmDriver` (`fake` or `firecracker`, default `fake`) is written as `VM_DRIVER` on computer-runtime in every
render, so the driver can be read from the manifest. Set it there, not in `services.computer-runtime.env.VM_DRIVER`.
`firecracker` needs KVM nodes (below) and also a privileged pod with the jailer and an image directory, which this chart does not
provide yet: a production Helm install supports computer tools only once it does.

In a production render (any enabled service has `NODE_ENV=production`, or has `NODE_ENV` in `secretEnv`, whose value the render cannot read) the render fails when:

- **G1** the driver is `fake` and computer tools are on (`COMPUTER_VMS_AVAILABLE` is `true` or `1` on agent-runtime or
  platform-api);
- **G2** `VM_DAEMON_URL_TEMPLATE` is set on computer-runtime (a vm-daemon on the tcp transport, which is not a
  Firecracker guest);
- **G3** `VM_DRIVER`, `VM_DAEMON_URL_TEMPLATE` or `COMPUTER_VMS_AVAILABLE` comes from `secretEnv` (the render cannot read it).

In every render it fails when **G4** `services.computer-runtime.env.VM_DRIVER` differs from `computer.vmDriver`, or
**G5** `computer.vmDriver` is neither `fake` nor `firecracker` (the schema rejects it too).

**G6** `computer.vmDriver` is `firecracker` and `computer.kvm` has neither a `nodeSelector` nor a `resourceName` (every render).

`computer.allowNonVmTransport=true` is the deliberate opt-out of G1 and G2 only. The guard covers Helm only; vm-daemon
itself also refuses unattended `exec`, `exec_root`, `install` and `start_program` on its tcp transport.

### KVM nodes

With `computer.vmDriver=firecracker` computer-runtime boots real VMs, so its pod must run on a node that has `/dev/kvm`.
The chart does not detect that; you tell it (`computer.kvm`, used only for `firecracker`, ignored for `fake`):

| Value                        | Default                  | Effect on the computer-runtime Deployment only                                                                                                                                                          |
| ---------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer.kvm.nodeSelector`  | `magnet.dev/kvm: 'true'` | `spec.nodeSelector`. Label your KVM nodes: `kubectl label node <node> magnet.dev/kvm=true`.                                                                                                             |
| `computer.kvm.tolerations`   | `[]`                     | `spec.tolerations`, for tainted KVM node pools.                                                                                                                                                         |
| `computer.kvm.resourceName`  | `''`                     | When set, `resources.limits.<resourceName>: <resourceCount>`, so a `/dev/kvm` device plugin (for example `devices.kubevirt.io/kvm` from KubeVirt's device plugin, or `squat.ai/kvm`) mounts the device. |
| `computer.kvm.resourceCount` | `1`                      | Count for `resourceName`.                                                                                                                                                                               |

The render fails (G6) when the driver is `firecracker` and `nodeSelector` and `resourceName` are both empty. With only a device
plugin, drop the label with `--set computer.kvm.nodeSelector=null`. If no node matches, the pod stays `Pending`
(`kubectl describe pod`). NOTES.txt prints the same requirement after install.

**Not provided yet, so computer tools still do not work from this chart alone:** the pod gets no security context
privileges, no `/dev/kvm` device mount (unless your device plugin adds one through `resourceName`), no jailer and no agent VM
image directory (the image must be baked or mounted by you). Setting `computer.vmDriver=firecracker` today only schedules the pod
on KVM nodes; it does not make Firecracker VMs start. Nested virtualisation on a cloud VM works only where the provider
enables it. Render-tested only: the scheduling and resource fields are checked in `helm template` output (`infra/helm-kvm.test.ts`);
no pod was scheduled on a real cluster.

## Host name (`ingress.host`)

`ingress.host` is the one setting for the public host name: the ingress rules and TLS hosts, `api.<host>` and `events.<host>`
(override with `ingress.apiHost` and `ingress.eventsHost`), the web origin, CORS and OAuth redirect values of every service,
the OIDC issuer and the redirect URI and web origin of the `magnet-web` client in the Keycloak realm import (the chart
rewrites the dev origin `http://localhost:5173` in `files/keycloak/magnet-realm.json` to `<scheme>://<ingress.host>` in the
`magnet-keycloak-realm` ConfigMap; no host is stored in the file). `values-saas.yaml` carries the placeholder `app.magnet.example`,
which never resolves: always set your own (`--set ingress.host=chat.example.com`; deploy.yml does). NOTES.txt warns while a
`.example` host is set. Keycloak imports the realm only when it does not exist, so after changing the host on an existing install
update the `magnet-web` client in the admin console.

## Seeding Vault (`infra/vault/helm-seed.sh`)

`infra/vault/helm-seed.sh` writes the Vault entries the ExternalSecrets read (database roles and DSNs, the Temporal
payload key, the Keycloak admin login, policy-guard keys, the VM CA, service and Temporal certificates), with random
values, and never replaces one that exists, so a rerun is safe. It needs an operator token (`VAULT_ADDR`, `VAULT_TOKEN`)
and `magnet/postgres/admin` to exist already. It does not write the three Vault client tokens (use
`infra/vault/helm-issue-tokens.sh issue`) or the S3, Slack and GitHub credentials you do not pass in the environment.
The header of the script lists every variable. `infra/helm-vault-seed.test.ts` runs the real script against a stand-in
`vault` CLI and checks the paths and keys against `deploy/services.yaml`; no real Vault was used. **ASSUMPTION: not verified against a real Vault:** that `vault kv put`/`kv patch` accept `key=@file` (Vault documents
`key=@file` for `vault write` and `@file.json` for `kv put`; the `kv put key=@file` form is taken from the shared argument parser, not tested). The Realm and host
rewrite above is covered by `infra/helm-realm-host.test.ts`.

## Per-service Vault tokens (#819)

Three services call Vault directly with a token: model-gateway, oauth-broker and egress-proxy. Each reads
its own token from its own Vault entry (`magnet/<svc>/vault`, key `token`). **Issue each of those tokens
with only its own policy.** Never reuse one token for two services, and never give a service the root
token or the `magnet-read` policy of the External Secrets role. The policies and the reasons for each
grant are in `docs/architecture/adr/0002-per-service-vault-tokens.md`. In short:

- **egress-proxy:** read only, on `users/+/creds/*` and `users/+/hosts/*`. It is the most exposed
  service (it parses traffic from user VMs), so it gets no write, no delete and no list.
- **oauth-broker:** write and delete `creds/conn.*`, read and write `oauth/conn.*`, list user ids.
- **model-gateway:** read and write `llm/`, `llm-pending/`, `creds/user.*`, `creds/web-search` and
  `hosts/` for users. No grant on `creds/conn.*`, which belongs to oauth-broker.

`files/vault-policies/*.hcl` holds the policies. They are identical copies of
`infra/vault/policies/*.hcl`, the ones Compose loads, and a test keeps them identical. They assume the
KV v2 mount `secret/`. If yours differs, change the `secret/` prefix before you load them.

With `vaultPolicies.enabled=true` (default `false`, which renders nothing) the chart:

- renders the ConfigMap `<release>-vault-policies` with the keys `magnet-model-gateway.hcl`,
  `magnet-oauth-broker.hcl` and `magnet-egress-proxy.hcl`;
- fails the render if two enabled services read `VAULT_TOKEN` from the same Vault path and key;
- fails the render if an enabled service reads `VAULT_TOKEN` but the chart has no policy for it.

The chart cannot see which policy a token in Vault really carries, and it creates and revokes no Vault
token (a hook Job would need a Vault admin token inside the cluster). Loading the policies, issuing the
tokens and **revoking the old ones is your job**, and `infra/vault/helm-issue-tokens.sh` does it from a
workstation. It needs `vault` and a Vault token (`VAULT_ADDR` and `VAULT_TOKEN` set; never one of the service
tokens) with these capabilities:

- `sys/policies/acl/magnet-*`: write the policies; `auth/token/create` with `update` **and `sudo`**: create the tokens
  (`issue` runs `vault token create -orphan`, and Vault refuses an orphan token without `sudo`);
- `update` on `auth/token/lookup`, `auth/token/lookup-accessor` and `auth/token/revoke-accessor`: find and revoke
  an old token by its accessor (no `sudo` needed); `read` on `auth/token/lookup-self` (the `default` policy has it);
- `create`, `read` and `update` on `<mount>/data/magnet/*/vault` and `read` on `<mount>/metadata/magnet/*/vault`:
  the token entries;
- `create`, `read` and `update` on `<mount>/data/magnet-ops/vault-accessors/*` and `read` on
  `<mount>/metadata/magnet-ops/vault-accessors/*`: the accessor ledger (below).

`auth/token/revoke-orphan` with `sudo` is used in one case only: `issue` got a token back from Vault without an
accessor and has to take it back.

**Accessors.** `issue` stores each token's accessor in the same write as the token (`magnet/<svc>/vault`, keys
`token` and `accessor`; External Secrets maps only `token`, so pods never see it) and appends it to a ledger,
`magnet-ops/vault-accessors/<svc>` (key `pending`, one accessor per line). The ledger is outside `magnet/*`, so
the `magnet-read` policy of External Secrets cannot read it, and it still names a token whose KV version was
deleted, destroyed or pruned. An accessor can look up or revoke a token but cannot be used to sign in.
`revoke-previous` removes an accessor from the ledger when it revokes the token (or finds it already gone).

```sh
# 1. Write the three policies, create one orphan token per service (only its own policy, TTL 2160h by default,
#    VAULT_SERVICES_TOKEN_TTL to change it) and store each at magnet/<svc>/vault (keys token and accessor) and its accessor in the
#    ledger magnet-ops/vault-accessors/<svc>. Revokes nothing.
infra/vault/helm-issue-tokens.sh issue
# 2. Let External Secrets sync (refreshInterval, or force it), then restart model-gateway, oauth-broker and
#    egress-proxy and check that they work (save an LLM key, connect an OAuth app, make one credentialed
#    egress request).
# 3. Only then revoke what the entries held before. Export VAULT_OLD_SHARED_TOKEN when one token that
#    all three services shared was never stored in those entries (for example a broad token you issued once
#    and pasted in three places). Read it without echoing it and do not write it in the command line, where it
#    would land in your shell history and in the process list:
#      read -r -s VAULT_OLD_SHARED_TOKEN && export VAULT_OLD_SHARED_TOKEN
infra/vault/helm-issue-tokens.sh revoke-previous
```

If `issue` stops on the second or third service, the earlier services already hold new tokens and every old token is still valid; fix the cause and run `issue` again (it rotates again, and `revoke-previous` retires every older version).

Why two steps: running pods keep the old token until they restart. Revoking first makes their Vault calls
fail with 403. `revoke-previous` works by accessor and can be run again after a failure:

1. The keep set is the accessors of the three current tokens and of `VAULT_TOKEN`. None of them is ever revoked.
2. The candidates are the accessors in every older KV version of the three entries, in the three ledgers, and the
   accessor of `VAULT_OLD_SHARED_TOKEN` when set. A token stored before accessors were recorded (an older
   version with no `accessor` key, or the old shared token) is turned into an accessor with one lookup; its value
   goes to `vault` on stdin only.
3. Each candidate outside the keep set is looked up by accessor and revoked **only if** it is an orphan whose
   policies are exactly `default` and `magnet-<svc>` (`magnet-services` for the old shared token) and whose display
   name is `token-magnet-<svc>` (`token-magnet-services`). Revoking by accessor also revokes child tokens, and such
   a token cannot have any: its policy grants no `auth/token/create`. Any other token is printed with its accessor
   and a reason, is left alone and is counted in a warning (exit 0): look at it with
   `vault token lookup -accessor <accessor>` and revoke it by hand if it is yours.
4. An accessor Vault calls `invalid accessor` is already gone and is dropped from the ledger. Any other lookup or
   revoke failure (a 403 because `VAULT_TOKEN` may not `update` `auth/token/lookup-accessor` or
   `auth/token/revoke-accessor`, a network error) leaves the token and its ledger entry in place, prints a warning
   and makes the run exit 1.

If `issue` could not store a new token and could not revoke it either, the message names its accessor and the
command to revoke it. If it stored the token but could not write the ledger, it says so, keeps the token (it may
already be in use) and exits 1: add the accessor to the ledger by hand. No script output or `vault` argument
contains a token value or the JSON of `token create` or `lookup`; accessors are printed, because manual recovery
needs them. If an older KV version was deleted or destroyed, a warning names the version; the ledger usually still
names its token and `revoke-previous` revokes it anyway. Without a ledger entry (a token issued before the ledger
existed) run `vault kv undelete -versions=<n> <mount>/magnet/<svc>/vault` for a deleted version and
`revoke-previous` again, or use the accessor search below. Policies you load by hand from the ConfigMap above work as well; the
script uses the same files (`infra/vault/policies/*.hcl`). Rollback: a revoked token cannot be brought back;
issue a new one with `issue` (or `vault token create` by hand) and restart the services.

An old token that sits in none of the three entries and that you cannot name stays valid until its TTL ends:
find it with `vault list auth/token/accessors` and `vault token lookup -accessor <accessor>` (look for a
policy wider than the three above, such as `root` or `magnet-services`) and revoke it with
`vault token revoke -accessor <accessor>`. There is no orphan mode by accessor (the Vault CLI rejects
`-mode=orphan` together with `-accessor`): this revokes the token and all its child tokens. That is safe for the
tokens `issue` creates, which are orphans and whose `magnet-<svc>` policies grant no `auth/token/create`, so they
have no children. For any other token, check `vault token lookup -accessor <accessor>` first.

The services renew their token at half the lease, so `VAULT_SERVICES_TOKEN_TTL` is only the renewal window.
`issue` also sets Vault's explicit max TTL, `VAULT_SERVICES_TOKEN_MAX_TTL` (default: the TTL, 2160h): renewal never
takes a token past it, so set it to your rotation interval, run `issue`, restart the services and then
`revoke-previous` again before it is reached. A token past its max TTL makes the service's Vault calls fail. Short-lived tokens through Kubernetes auth are the next slice of #819 and are not in the chart yet.

## Adding a service

Edit `deploy/services.yaml`, then run `pnpm deploy:gen`.
