# Development

How to run Magnet on your machine and work on it. For the short version, see the
[README](../README.md#quick-start).

## Run the message path locally

1. Create your env file and fill it in (see [Environment file](#environment-file)).
2. Start the dev infrastructure with `pnpm infra:up`.
3. Start every service with `pnpm dev:all`.

```sh
cp .env.example .env
# (fill in .env)
pnpm infra:up
pnpm dev:all
```

4. Connect a model provider (see [Model credentials](#model-credentials)).
5. Open the web app at http://localhost:5173, register and get the account approved (see
   [Sign-in and approval](#sign-in-and-approval)).
6. The first sign-in creates your first agent (see [First agent](#first-agent)).
7. Reload the app, pick the agent and send a message.

A single service can still run with `pnpm --filter @magnet/<name> dev`. `vm-daemon` normally runs
inside agent VMs.

### Environment file

Use example values for these keys:

- `OIDC_*`: issuer `http://localhost:8080/realms/magnet`, audience `magnet-api`.
- `REGISTRY_URL`, `MEMORY_ENGINE_URL` and `MODEL_GATEWAY_URL`: the gRPC URLs `https://localhost:4101`,
  `https://localhost:4103` and `https://localhost:4102`. These servers accept mTLS only.
- `VITE_*`: the Keycloak issuer, client `magnet-web`, and the local platform-api and event-ingestion
  URLs.

Optional keys are marked in `.env.example`. `pnpm dev:all` lists any required key that is missing or
empty.

`COMPUTER_TICKET_SECRET` is required. It needs at least 32 characters, for example `openssl rand -hex 32`.

`dev:all` runs computer-runtime as a host process, which cannot run Firecracker:

- `pnpm dev:all` defaults `VM_DRIVER=fake` when `.env` leaves it empty.
- It defaults `COMPUTER_VMS_AVAILABLE=false` whenever the driver is `fake` and the flag is blank. An
  explicit value wins.
- Under docker compose the flag does not follow the driver: Compose cannot derive one variable from
  another.

Like Compose, `pnpm dev:all` only maps `.env` keys the service manifest declares. `MODEL_ALLOWLIST` is
not in `deploy/services.yaml`, so it has no effect under `dev:all`.

### What `pnpm dev:all` does

- Validates `.env` against `.env.example` and lists missing or empty keys.
- A same-name `.env` value wins over the manifest and `compose.env`. An existing `.env` must
  therefore switch `REGISTRY_URL`, `MODEL_GATEWAY_URL` and `MEMORY_ENGINE_URL` from `http://` to
  `https://` (agent-registry, model-gateway and memory-engine accept mTLS only).
- Checks that the infra containers are up. One-shot jobs such as `migrate` count once they have exited
  with code 0. Otherwise it tells you to run `pnpm infra:up`.
- Generates mTLS material if `infra/tls/dev-all/` lacks what `policy-guard`, `agent-runtime` and
  `egress-proxy` need. See [Dev TLS material](#dev-tls-material).
- Runs `pnpm db:migrate` (`DATABASE_URL` from `.env`).
- Starts every service in `deploy/services.yaml`, including `web-app`, with prefixed, colored logs.
  Per-service environment comes from the manifest (`env`, `compose.env`, `build.args`) and `.env`.
  Container host names map to `localhost`, `DATABASE_URL` is built from each `*_DB_PASSWORD`, and mTLS
  paths map under `infra/tls/dev-all/`.
- Ctrl+C (SIGINT), or a first SIGTERM/SIGHUP, stops every service's process group with SIGTERM. It
  SIGKILLs any still running after a 5 s grace period. A crashing service does not stop the others.
- Further Ctrl+C presses during shutdown are ignored. A second SIGTERM or SIGHUP force-kills
  immediately.

#### Dev TLS material

- The material is a local dev CA, per-service certificates and the policy-guard signing key, made with
  `openssl` (needs `openssl` on PATH).
- `dev:all` always uses `infra/tls/dev-all/`, independent of `MAGNET_TLS_DIR`. It never collides with
  Compose material owned by uid 65532.
- It skips this when the files exist. Delete the directory to regenerate.
- The directory is git-ignored via `infra/tls/*` (the CA and signing keys are private). The script prints
  where the files went.
- `infra/tls/` itself is tracked (`.gitkeep`) so it belongs to your user. Otherwise Docker creates it as
  root for the Compose bind mount and `dev:all` cannot create `infra/tls/dev-all/`.
- `ca.crt` and `ca.key` can mint agent SVIDs via `scripts/dev-agent-svid.mjs`.

### Smoke run

The `Dev-all smoke` workflow (see [testing](testing.md)) runs the stack with a generated
`.env`. It requires every service's health endpoint to return 200.

Locally, run `node scripts/dev-all-smoke-env.mjs`. It writes a throw-away `.env` and refuses to
overwrite an existing one. Then run `pnpm infra:up` and `pnpm dev:all:smoke`.

### Ports

| Service           | Port                                        |
| ----------------- | ------------------------------------------- |
| platform-api      | 4000 (internal 4001)                        |
| event-ingestion   | 4010 (internal 4011)                        |
| channel-gateway   | 4020 (internal 4021)                        |
| agent-runtime     | 4030                                        |
| agent-worker      | 4040                                        |
| task-scheduler    | 4050                                        |
| agent-registry    | 4060 (gRPC 4101)                            |
| tool-mcp-registry | 4070 (gRPC 4111)                            |
| memory-engine     | 4080 (gRPC 4103)                            |
| model-gateway     | 4090 (gRPC 4102)                            |
| connector-runner  | 4100 (gRPC 4121)                            |
| policy-guard      | 4200 (gRPC 4201)                            |
| egress-proxy      | 4210 (gRPC 4211, proxy 4212, VM proxy 4213) |
| oauth-broker      | 4220 (gRPC 4221)                            |
| vm-daemon         | 4230                                        |
| computer-runtime  | 4240 (gRPC 4241)                            |
| web-app           | 5173                                        |

The dev stack adds Keycloak 8080, Postgres 5432, Temporal 7233, Vault 8210 (TLS) and the object store
9000 and 9001. All are bound to 127.0.0.1 by default.

### Model credentials

- Credentials are per user. Each user connects a provider through platform-api, which stores it in
  Vault at `secret/users/<uid>/llm/<provider>`.
- The API key and the subscription sign-in are stored side by side in that document.
- Claude subscription sign-in is offered only when `CLAUDE_SUBSCRIPTION_AVAILABLE` is `true` and
  `ANTHROPIC_OAUTH_CLIENT_ID` is set.
- There are no operator keys (see `services/model-gateway/README.md`).

### Sign-in and approval

Opening the web app redirects to the Keycloak sign-in. Register a user there (realm `magnet`, client
`magnet-web`, self-registration enabled). The first login provisions the user.

Email verification is off (`verifyEmail: false` in the realm, #819). The realm has no SMTP server, so
turning it on would leave every new user stuck at the login. A self-registered user can therefore claim
any address.

`MAGNET_ADMIN_EMAILS` only matches a token with `email_verified: true`. No self-registered address is an
admin until the operator configures SMTP and enables `verifyEmail`.

New accounts wait for admin approval. A new account stays `pending` unless its verified email is in
`MAGNET_ADMIN_EMAILS`. To approve yourself on a dev stack:

1. Set `MAGNET_ADMIN_EMAILS` to your address in `.env`.
2. In the Keycloak admin console (`KEYCLOAK_ADMIN_USER`), open realm `magnet`, then Users, then your
   user. Turn "Email verified" on and save.
3. Sign out of Magnet and sign in again.

Never mark an address verified that you have not confirmed belongs to that person. These steps come
from the comments in `.env.example` and migration `0251_account_cap_admin_email.sql`.

**First user of a local install.** `deploy/install.sh local` writes `MAGNET_FIRST_USER_ADMIN=1` to a new `.env`
(never in domain mode, and `install.sh --verify` refuses it there). With it, Agent Registry gives the first account
of the install the admin role and approves it, so no mail server or `MAGNET_ADMIN_EMAILS` step is needed:

- It takes effect only for a token whose issuer is a plain-http loopback URL (`http://localhost`,
  `http://127.0.0.1`, `http://[::1]`). A flag left on an install behind an https issuer does nothing.
- The claim (`registry.first_admin_claim`, migration 0327) is taken once, while the account is the only row of
  `registry.user`, and is never given back (not even when that user is erased). A second sign-up, however fast, is a
  normal `pending` account; so is any account when `seed-agent` or another sign-up came first (the rule fails
  closed: use the `MAGNET_ADMIN_EMAILS` steps above).
- The claim holder is an admin for the admin screens (approve, reject, decisions, license, feedback). It is
  independent of `MAGNET_ADMIN_EMAILS`, which still works beside it.
- **Register the first account yourself, right after `install.sh local`, especially on a shared host.** Whoever
  signs up first holds the claim, and it is never given back. Until you register, anyone who can reach the sign-in page
  of the install (another user of the same machine, or a network that can reach its ports) can take it.
- The claim needs the account to be the only one on the install, so an install that already has two or more accounts is not changed.

### First agent

Nothing to do. The first `GET /v1/me` of a new user (the web app's first call after sign-in) creates an
**Assistant** for them and makes it their default agent. The web app then opens straight into its chat.

- The agent has the handle `<username>-agent`, default instructions and the model catalogue's default
  model.
- It runs once per user, guarded by a per-user lock and a marker row. A user who later deletes every
  agent does not get a new one.
- If it cannot run (registry down), the web app shows a welcome screen with **Try again**
  (`POST /v1/agents:bootstrap`) and **Create your first agent**.
- More agents: **+ New agent** (or Cmd/Ctrl+N).

To seed one from the CLI instead, `DATABASE_URL` must be a role that may `SET ROLE registry_owner`. That
is the migrator URL used for `pnpm db:migrate`: the `DATABASE_URL` in `.env`, or the one `pnpm dev:all`
derives from `MAGNET_DB_PASSWORD`. A per-service URL does not work.

```sh
pnpm --filter @magnet/agent-registry seed:agent --username <u> --suffix <s>
```

### Step-up auth

- The `magnet` realm maps `acr` values `basic` (LoA 1) and `stepup` (LoA 2) via `acr.loa.map`.
- A normal login (password) yields `acr` `1`/`basic` and no WebAuthn prompt.
- Starting the authorization request with `acr_values=stepup` forces WebAuthn re-authentication (max age
  300 s). The access token then carries `acr=stepup` and a fresh `auth_time`.
- A user without a credential is asked to enrol one via the `webauthn-register` required action on that
  first step-up (or in the Keycloak account console).
- The guard's `STEP_UP_ACR` default `stepup` must equal this value.

## Connectors and the brain

GitHub sign-in needs an OAuth app. Set `OAUTH_CLIENT_ID_GITHUB` and `OAUTH_CLIENT_SECRET_GITHUB` in
`.env`. Leave `OAUTH_CLIENT_ID_GITHUB` empty to disable it. The redirect is `OAUTH_REDIRECT_URI`,
default `http://localhost:5173/oauth/callback`.

The listed connectors are the JSON files in `services/tool-mcp-registry/connectors/`. Helm keeps a copy
in `deploy/helm/magnet/files/listed-connectors/`, which must match. Users manage their connections on the
Connections page. To connect a vendor's MCP server with a token, see [connectors](connectors.md).

The brain is an optional learner in memory-engine:

- Each user sets it to off, shadow or on per agent on the Lessons page.
- The learning job runs hourly by default in the shipped Compose and Helm setups
  (`BRAIN_JOB_INTERVAL_MS`, default `3600000`, set in `deploy/services.yaml`). Set it to `0` to turn it
  off.
- The job is DB-only and processes only users who opted in (a non-off brain setting). New users stay
  off.

See [services/memory-engine/README.md](../services/memory-engine/README.md).

## Adding a service

1. Copy `services/platform-api` to `services/<name>`.
2. Rename the package in `package.json`, change the service name in `src/main.ts` and the default port
   in `src/config.ts`, then run `pnpm install`.
3. To deploy it, add an entry to `deploy/services.yaml` (image, ports, `healthPath`, `secretEnv` Vault
   references, `deploy` flags) and run `pnpm deploy:gen`.
4. Commit the regenerated files: `deploy/compose/services.generated.yml` and
   `deploy/helm/magnet/values.yaml`. `pnpm deploy:check` fails on drift.
5. Seed any new Vault paths it reads (see [self-hosting](self-hosting.md)).

## Dev infrastructure

`docker-compose.yml` runs the dev-only stack. Copy `.env.example` to `.env`, fill in every value, then run
`pnpm infra:up`. Stop it with `pnpm infra:down`.

- Postgres with pgvector. It creates the `temporal`, `temporal_visibility`, `keycloak` and `magnet`
  databases on first start via `infra/postgres/init`.
- Temporal. Its web UI on 8233 is opt-in: `docker compose --profile temporal-ui up -d` (#1017).
- Keycloak.
- Vault, Silo (the object store) and SPIRE, described below.

### Vault

- A persistent Vault: file storage on the `vault-data` volume, auto-unsealed.
- A one-shot `vault-init` service initialises it on first start. It stores the unseal key in the
  `vault-init-data` volume and enables KV v2 at `secret/`.
- It writes one least-privilege policy per Vault client (`infra/vault/policies/`, ADR 0002: no `sys/`,
  `auth/` or `sudo`). It creates one token for each: `VAULT_MODEL_GATEWAY_TOKEN`,
  `VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN` (egress-proxy's is read only). Each token has
  only its own policy plus Vault's `default`.
- It still keeps the deprecated shared `VAULT_DEV_ROOT_TOKEN` token (`magnet-services` policy) that no
  service uses, for one release. Retire it with `VAULT_REVOKE_SHARED_TOKEN=1` (see `docs/release-notes.md`
  for the order of steps).
- The services renew the tokens at half the lease, so `VAULT_SERVICES_TOKEN_TTL` (default 87600h) is only
  the renewal window. The hard ceiling is `VAULT_SERVICES_TOKEN_MAX_TTL` (default 87600h). See
  `.env.example` before shortening them.
- None is a root token. A token with more than its policy is revoked and recreated on the next `up`.
- Changing a value in `.env` makes the next `up` revoke the token it replaced, by the accessor that
  `vault-init` recorded on `vault-init-data` (`token-accessors/`, accessors only). A token made before
  that record existed is not in it: revoke it by hand (see `docs/release-notes.md`).
- Users' provider API keys survive `docker compose down`/`up` and restarts. Only `docker compose down -v`
  wipes them. Dropping just one of the two Vault volumes leaves it unusable, so remove both.

### Silo (object store)

- Silo is MinIO-compatible. A one-shot `minio-init` service creates the private `magnet-shared` bucket
  for the shared folder and one MinIO user per service: `magnet-platform-api`, `magnet-agent-worker`,
  `magnet-computer-runtime` and `magnet-memory-engine`.
- The passwords come from `MINIO_PLATFORM_API_PASSWORD`, `MINIO_AGENT_WORKER_PASSWORD`,
  `MINIO_COMPUTER_RUNTIME_PASSWORD` and `MINIO_MEMORY_ENGINE_PASSWORD`.
- agent-worker's user reaches only the `step-checkpoints/` prefix. memory-engine's user only reads every
  shared-file object. No service uses the MinIO root credentials.
- `minio-init` also sets one lifecycle rule on the bucket: objects under `step-checkpoints/` expire
  after 7 days (#1430, decision D5). Checkpoints belong to no user, so no release row or sweep reaches
  them. The rule names that prefix only; it is added once (the script lists the bucket's rules first)
  and never removed by the script. A production store brings its own rule: the same prefix, 7 days,
  expiry only (`mc ilm rule add --prefix step-checkpoints/ --expire-days 7 ALIAS/BUCKET`, or the
  store's console). A bucket that is versioned keeps old versions: the shared-file sweep refuses to
  run on one, and an expiry rule there needs a noncurrent-version rule as well.
- The bundled object store (the `minio` service) is [PGSTY Silo](https://github.com/pgsty/silo), the
  maintained MinIO fork (AGPL-3.0). It runs as an unmodified upstream image pinned by tag and digest
  (`docker.io/pgsty/silo:RELEASE.2026-11-12T00-00-00Z`).
- It keeps MinIO's S3 and `mc admin` APIs, the `MINIO_*` variables and ports 9000/9001, so the service
  name and settings are unchanged.
- It is for local/dev use only: Helm and production deployments bring their own S3-compatible store
  (`SHARED_FILES_S3_*`).
- To bump it, change the image reference in `docker-compose.yml` and the matching `MINIO_MC_IMAGE` in
  `.github/workflows/ci.yml` together.

### SPIRE

- The SPIRE agent attests with x509pop and pins the dev CA through `trust_bundle_path`
  (`infra/spire/agent.conf`).
- The SPIRE server keeps its data in the `spire-server-data` volume at `/var/lib/spire/server`.
- Each time the `spire-server` container starts, its entrypoint runs `infra/spire/preflight.sh server`
  and then starts the server. The check resets the server's datastore and keys when the stored bundle
  lacks the dev CA. It keeps them (with a warning) when it cannot read them. A failed check never stops
  the server from starting.
- `docker compose up` runs the one-shot `spire-agent-preflight` service before `spire-agent`. It resets
  the agent's cached state when its bundle lacks the dev CA. It keeps it (with a warning, exit 0) when it
  cannot read that state or when the agent using the volume is running.

### Application services under Compose

`pnpm --filter @magnet/infra test` checks the compose file statically: pinned tags, no literal secrets,
and every variable listed in `.env.example`.

- Plain `docker compose up -d --build` runs the one-shot `migrate` service and starts the default stack.
- The opt-in service (channel-gateway) needs `--profile apps`. The Temporal web UI needs
  `--profile temporal-ui`.
- `docker compose --profile tools run --rm seed-agent` seeds a dev agent.
- An experimental lighter stack has no object store and no computer feature:
  `docker compose -f docker-compose.yml -f deploy/compose/light.yml up -d`. It needs Compose 2.24 or
  later, and SPIRE stays. See the header of `deploy/compose/light.yml`. Back it up with
  `deploy/backup/backup.sh --light` (#1017).
- The service definitions are generated into `deploy/compose/services.generated.yml` from
  `deploy/services.yaml`. Do not edit that file by hand.

## Database migrations

SQL migrations live in `db/migrations` and are applied in lexical order by `@magnet/db`. Each one runs in
its own transaction and is recorded in `public.schema_migrations`.

1. Set `DATABASE_URL`. Locally it is `postgres://magnet:<MAGNET_DB_PASSWORD>@localhost:5432/magnet`. The
   `magnet` role is created by `infra/postgres/init`.
2. Run `pnpm db:migrate`.

Rules:

- Each schema is owned by a NOLOGIN role.
- The owner, every extra writer role, the allowed SECURITY DEFINER functions and the RLS exemptions per
  schema are listed in `packages/db/schema-ownership.yaml`. `packages/db/src/schema-ownership.db.test.ts`
  checks that file against the real grants.
- Login roles and passwords are provisioned by deployment, never in SQL.
- Tenant tables use forced row-level security keyed on `current_setting('app.user_id')`.
- There are no down migrations. Re-applying is a no-op, which the tests check.

The DB and Temporal tests are skipped unless their services are configured. See
[Integration tests](testing.md#integration-tests).

## Rust services

The Cargo workspace (`Cargo.toml`) holds seven crates under `crates/` (`action-hash`, `call-shape`,
`devflow`, `exec-token`, `guard-proto`, `service-kit`, `token-verify`) and five services under
`services/`: `policy-guard`, `egress-proxy`, `oauth-broker`, `vm-daemon` and `computer-runtime`.

- Each service reads `PORT`, `GRPC_PORT` and `LOG_LEVEL` from env.
- Run one with `cargo run -p policy-guard`.
- `pnpm lint` runs `cargo fmt --check` and `cargo clippy -D warnings`.
- `pnpm test` runs `cargo test --workspace`.

Comments in `.toml` files are not kept, so the reasons behind them live here.

- `.cargo/audit.toml`: each ignored advisory is a reviewed, non-exploitable finding (security review on #804, item E part 1). Remove an entry when the upstream fix lands. `RUSTSEC-2023-0071` (RSA Marvin timing attack) needs a private-key operation, and policy-guard only verifies RS256 with public JWKs (through `jsonwebtoken`). `RUSTSEC-2026-0387` is a timing leak on secret integers, and policy-guard only does ES256 verification, where every operand is public. `RUSTSEC-2026-0459` is `libsqlite3-sys`, only an optional `sqlx` dependency in `Cargo.lock`; the workspace uses `sqlx` with postgres only, so it is never compiled.
- `serde_jcs` 0.2 formats integers above 2^53 as doubles (RFC 8785). `action-hash` `canonical_arguments` rejects those before any hash, so hashes are unchanged.
- `reqwest` takes its TLS from `service_kit::http_client` (aws-lc-rs, bundled webpki roots), never its own rustls setup. `rustls-no-provider` keeps reqwest from choosing a provider, and a client built without it panics.
- `htmd` (used by the vm-daemon `read_page`, HTML to Markdown) uses the `rcdom` backend (MIT/Apache-2.0) instead of the default `ego-tree` one (ISC).
- `regex` in the workspace is for devflow's secret, declaration and manifest patterns.
- `service-kit` feature `test-certs` exposes `test_certs`, a generator of throwaway CA and SPIFFE SVID PEMs.
- `computer-runtime` dependencies: `bytes` for the snapshot pack (`snapshot_pack`: `Bytes` chunks and independent zstd frames); `rcgen` with `x509-parser` mints each Firecracker guest's leaf certificate from the issuer CA and can sign with an existing CA certificate (`CertificateParams::from_ca_cert_pem`); `x509-parser` splits a configured CA certificate's PEM block (`driver::firecracker::config`); `regex` matches the files@1 grep and glob actions. Feature `firecracker-it` builds `tests/driver_firecracker.rs`, the driver contract against real Firecracker VMs. It needs KVM and an image; see that file for its `FIRECRACKER_IT_*` variables.

## Protobuf contract

The contracts live in `proto/` (`guard`, `platform`, `registry`, `oauth`, `computer` and `vmdaemon`; `spire` and `vendor` are vendored). `proto/guard/v1` defines the Policy Guard contract: the `PolicyGuard` and `KeyDistribution` services and
`DelegationStartInput`.

- It is linted by `buf lint` as part of `pnpm lint`.
- TypeScript code is generated into `packages/guard-proto/src/gen` and committed. Regenerate it with
  `pnpm proto:gen` after editing a `.proto`.
- Rust code is generated at build time by `crates/guard-proto/build.rs`.
