<div align="center">

<img src="apps/web-app/public/brand/logo-mark.svg" alt="Magnet logo" width="96" height="96">

# Magnet

**A workspace for AI teammates.** Run agents on sandboxed VMs, each on the model you choose, with a policy service that asks you before anything sensitive happens.

[Quick start](#run-it-locally) · [Self-host](#self-host-from-a-clean-checkout) · [Architecture](docs/architecture/overview.md) · [Docs](docs/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-dark.png">
  <img src="docs/images/chat-light.png" alt="Magnet chat: an agent runs checks, then asks for approval before it emails ops" width="900">
</picture>

</div>

## At a glance

| Agents act, you approve                                                                                                                                                                         | Agents work together in rooms                                                                                                                                                                |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every sensitive action stops at an approval card. A separate policy service decides what each agent may do.                                                                                     | Put two or more agents in a room. One leads, the others pick up handoffs, and loops pause for you.                                                                                           |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-dark.png"><img src="docs/images/chat-light.png" alt="A chat thread with an approval card" width="440"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/room-dark.png"><img src="docs/images/room-light.png" alt="A room with its lead and members" width="440"></picture> |

| Connect your tools                                                                                                                                                                    | Works on a phone                                                                                                                                                                                           |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add apps from the connector catalogue or bring your own MCP servers. Turn tools on per agent.                                                                                         | The web app is a PWA. The agent list becomes a drawer on small screens.                                                                                                                                    |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/tools-dark.png"><img src="docs/images/tools-light.png" alt="The Tools settings page" width="440"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-phone-dark.png"><img src="docs/images/chat-phone-light.png" alt="The chat on a 390 pixel wide phone" width="200"></picture> |

_Screenshots come from the web app running against its fixture mock API, so the agents and messages are sample data._

> **Source-available, not open source.** Magnet is licensed under the
> [PolyForm Noncommercial License 1.0.0](LICENSE). Personal, research, educational, charitable and
> public-sector use is free. Use by or for a for-profit company needs a commercial license, with a
> free 30-day evaluation and a free license on request for small companies. See
> [COMMERCIAL.md](COMMERCIAL.md).

## About

Magnet is a multi-agent platform: users run agents that act through sandboxed VMs, governed by a separate policy service and backed by durable workflows, memory and an event log. Users connect outside apps through a connector catalogue or their own MCP servers, and an optional brain learns lessons from tool outcomes. See [docs/architecture/overview.md](docs/architecture/overview.md) for the full architecture.

## Prerequisites

- Node 24 and pnpm 12
- Rust stable
- Docker (optional)

## Repo layout

| Path            | Contents                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `services/`     | TypeScript backend services                                                                                                         |
| `apps/`         | Frontend apps (`web-app` PWA)                                                                                                       |
| `packages/`     | Shared TypeScript packages                                                                                                          |
| `crates/`       | Shared Rust crates (action-hash, call-shape, exec-token, guard-proto, service-kit, token-verify) and the devflow repo helper CLI    |
| `proto/`        | Protobuf contracts (`guard`, `platform`, `registry`, `oauth`, `computer`, `runtime`, `vmdaemon`; `spire` and `vendor` are vendored) |
| `db/migrations` | Postgres migrations                                                                                                                 |
| `infra/`        | Dev infrastructure configs and compose test                                                                                         |
| `deploy/`       | Service manifest, Dockerfiles, Helm chart                                                                                           |
| `infra/tofu/`   | OpenTofu modules, providers and envs                                                                                                |

## Ports

| Service           | Port                         |
| ----------------- | ---------------------------- |
| platform-api      | 4000 (internal 4001)         |
| event-ingestion   | 4010 (internal 4011)         |
| channel-gateway   | 4020 (internal 4021)         |
| agent-runtime     | 4030                         |
| agent-worker      | 4040                         |
| task-scheduler    | 4050                         |
| agent-registry    | 4060 (gRPC 4101)             |
| tool-mcp-registry | 4070 (gRPC 4111)             |
| memory-engine     | 4080 (gRPC 4103)             |
| model-gateway     | 4090 (gRPC 4102)             |
| connector-runner  | 4100 (gRPC 4121)             |
| policy-guard      | 4200 (gRPC 4201)             |
| egress-proxy      | 4210 (gRPC 4211, proxy 4212) |
| oauth-broker      | 4220 (gRPC 4221)             |
| vm-daemon         | 4230                         |
| computer-runtime  | 4240 (gRPC 4241)             |
| web-app           | 5173                         |

## Commands

```sh
pnpm install
pnpm lint
pnpm test
pnpm dev:all
pnpm --filter @magnet/platform-api dev
```

## Run the message path locally

1. Create your env file with `cp .env.example .env` and fill it in. Use example values for `OIDC_*` (issuer `http://localhost:8080/realms/magnet`, audience `magnet-api`), the `REGISTRY_URL`, `MEMORY_ENGINE_URL` and `MODEL_GATEWAY_URL` gRPC URLs (`https://localhost:4101`, `https://localhost:4103` and `https://localhost:4102`; these servers accept mTLS only) and the `VITE_*` values (Keycloak issuer, client `magnet-web`, and the local platform-api and event-ingestion URLs). Optional keys that may stay blank: `POSTGRES_PORT`, `MAGNET_IMAGE_TAG`, `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`, `MAGNET_TLS_DIR` (only used by Compose), `VM_IMAGE_VERSION` and `AGENT_VM_IMAGE_DIR`. `COMPUTER_TICKET_SECRET` is required (at least 32 characters, e.g. `openssl rand -hex 32`). `dev:all` runs computer-runtime as a host process, which cannot run Firecracker: `pnpm dev:all` defaults `VM_DRIVER=fake` when `.env` leaves it empty, and defaults `COMPUTER_VMS_AVAILABLE=false` whenever the driver is `fake` and the flag is blank (an explicit value wins). Under docker compose the flag does not follow the driver: Compose cannot derive one variable from another. Like Compose, `pnpm dev:all` only maps `.env` keys the service manifest declares, so `MODEL_ALLOWLIST` (not in `deploy/services.yaml`) has no effect under `dev:all`.
2. Start the dev infrastructure with `pnpm infra:up`.
3. Start every service with `pnpm dev:all`.

```sh
cp .env.example .env
# (fill in .env)
pnpm infra:up
pnpm dev:all
```

`pnpm dev:all` does the following:

- Validates `.env` against `.env.example` and lists missing or empty keys.
- A same-name `.env` value wins over the manifest and `compose.env`, so an existing `.env` must switch `REGISTRY_URL`, `MODEL_GATEWAY_URL` and `MEMORY_ENGINE_URL` from `http://` to `https://` (agent-registry, model-gateway and memory-engine accept mTLS only).
- Checks that the infra containers are up (one-shot jobs such as `migrate` count once they have exited with code 0); otherwise it tells you to run `pnpm infra:up`.
- If `infra/tls/dev-all/` lacks the mTLS material that `policy-guard`, `agent-runtime` and `egress-proxy` need, it generates a local dev CA, per-service certificates and the policy-guard signing key there with `openssl` (needs `openssl` on PATH). `dev:all` always uses this directory, independent of `MAGNET_TLS_DIR`, so it never collides with Compose material owned by uid 65532. It skips this when the files exist; delete the directory to regenerate. It is git-ignored via `infra/tls/` (the CA and signing keys are private). The script prints where the files went. `ca.crt` and `ca.key` can mint agent SVIDs via `scripts/dev-agent-svid.mjs`.
- Runs `pnpm db:migrate` (`DATABASE_URL` from `.env`).
- Starts every service in `deploy/services.yaml`, including `web-app`, with prefixed, colored logs. Per-service environment comes from the manifest (`env`, `compose.env`, `build.args`) and `.env`, with container host names mapped to `localhost`, `DATABASE_URL` built from each `*_DB_PASSWORD`, and mTLS paths mapped under `infra/tls/dev-all/`.
- Ctrl+C (SIGINT), or a first SIGTERM/SIGHUP, stops every service's process group with SIGTERM and SIGKILLs any still running after a 5 s grace period. Further Ctrl+C presses during shutdown are ignored, while a second SIGTERM or SIGHUP force-kills immediately. A crashing service does not stop the others.

The CI workflow `Dev-all smoke` runs the stack with a generated `.env` and requires every service's health endpoint to return 200. Locally, run `node scripts/dev-all-smoke-env.mjs` (writes a throw-away `.env`, refuses to overwrite an existing one), then `pnpm infra:up` and `pnpm dev:all:smoke`.

`vm-daemon` normally runs inside agent VMs. A single service can still run with `pnpm --filter @magnet/<name> dev`.

4. Model credentials are per user: each user connects a provider through platform-api, which stores it in Vault at `secret/users/<uid>/llm/<provider>`. The API key and the subscription sign-in are stored side by side in that document. Claude subscription sign-in is offered only when `CLAUDE_SUBSCRIPTION_AVAILABLE` is `true` and `ANTHROPIC_OAUTH_CLIENT_ID` is set. There are no operator keys (see `services/model-gateway/README.md`).
5. Open the web app at http://localhost:5173 and the app redirects to the Keycloak sign-in, where you register a user (realm `magnet`, client `magnet-web`, self-registration enabled). The first login provisions the user. Email verification is off (`verifyEmail: false` in the realm, #819): the realm has no SMTP server, so turning it on would leave every new user stuck at the login. A self-registered user can therefore claim any address, and `MAGNET_ADMIN_EMAILS` only matches a token with `email_verified: true`, so no self-registered address is an admin until the operator configures SMTP and enables `verifyEmail`. New accounts also wait for admin approval.
6. First agent: nothing to do. The first `GET /v1/me` of a new user (the web app's first call after sign-in) creates an **Assistant** for them (handle `<username>-agent`, default instructions, the model catalogue's default model) and makes it their default agent, so the web app opens straight into its chat. It runs once per user, guarded by a per-user lock and a marker row, so a user who later deletes every agent does not get a new one. If it cannot run (registry down) the web app shows a welcome screen with **Try again** (`POST /v1/agents:bootstrap`) and **Create your first agent**. More agents: **+ New agent** (or Cmd/Ctrl+N). To seed one from the CLI instead, `DATABASE_URL` must be a role that may `SET ROLE registry_owner`, i.e. the migrator URL used for `pnpm db:migrate` (the `DATABASE_URL` in `.env`, or the one `pnpm dev:all` derives from `MAGNET_DB_PASSWORD`; not a per-service one): `pnpm --filter @magnet/agent-registry seed:agent --username <u> --suffix <s>`.
7. Reload the app, pick the agent and send a message.

   Step-up auth: the `magnet` realm maps `acr` values `basic` (LoA 1) and `stepup` (LoA 2) via `acr.loa.map`. A normal login (password) yields `acr` `1`/`basic` and no WebAuthn prompt. Starting the authorization request with `acr_values=stepup` forces WebAuthn re-authentication (max age 300 s) and the access token then carries `acr=stepup` and a fresh `auth_time`. A user without a credential is asked to enrol one via the `webauthn-register` required action on that first step-up (or in the Keycloak account console). The guard's `STEP_UP_ACR` default `stepup` must equal this value.

## Connectors and the brain

GitHub sign-in needs an OAuth app. Set `OAUTH_CLIENT_ID_GITHUB` and `OAUTH_CLIENT_SECRET_GITHUB` in `.env`; leave `OAUTH_CLIENT_ID_GITHUB` empty to disable it. The redirect is `OAUTH_REDIRECT_URI`, default `http://localhost:5173/oauth/callback`. The listed connectors are the JSON files in `services/tool-mcp-registry/connectors/`; Helm keeps a copy in `deploy/helm/magnet/files/listed-connectors/`, which must match. Users manage their connections on the Connections page.

The brain is an optional learner in memory-engine. Each user sets it to off, shadow or on per agent on the Lessons page. The learning job runs hourly by default in the shipped Compose and Helm setups (`BRAIN_JOB_INTERVAL_MS`, default `3600000`, set in `deploy/services.yaml`); set it to `0` to turn it off. The job is DB-only and processes only users who opted in (a non-off brain setting); new users stay off. See [services/memory-engine/README.md](services/memory-engine/README.md).

## Adding a service

Copy `services/platform-api` to `services/<name>`, rename the package in `package.json`, change the service name in `src/main.ts` and the default port in `src/config.ts`, then run `pnpm install`. To deploy it, add an entry to `deploy/services.yaml` (image, ports, `healthPath`, `secretEnv` Vault references, `deploy` flags) and run `pnpm deploy:gen`. That regenerates `deploy/compose/services.generated.yml` and `deploy/helm/magnet/values.yaml`; CI fails on drift (`pnpm deploy:check`). Seed any new Vault paths it reads (see Self-host from a clean checkout).

## Dev infrastructure

`docker-compose.yml` runs the dev-only stack: Postgres with pgvector, Temporal (its web UI on 8233 is opt-in: `docker compose --profile temporal-ui up -d`, #1017), Keycloak, a persistent Vault (file storage on the `vault-data` volume, auto-unsealed; a one-shot `vault-init` service initialises it on first start, stores the unseal key in the `vault-init-data` volume, enables KV v2 at `secret/`, writes one least-privilege policy per Vault client (`infra/vault/policies/`, ADR 0002: no `sys/`, `auth/` or `sudo`) and creates one token for each, `VAULT_MODEL_GATEWAY_TOKEN`, `VAULT_OAUTH_BROKER_TOKEN` and `VAULT_EGRESS_PROXY_TOKEN` (egress-proxy's is read only), with only its own policy plus Vault's `default`; it still keeps the deprecated shared `VAULT_DEV_ROOT_TOKEN` token (`magnet-services` policy) that no service uses, for one release, unless you retire it with `VAULT_REVOKE_SHARED_TOKEN=1` (see `docs/release-notes.md` for the order of steps). The services renew them at half the lease, so `VAULT_SERVICES_TOKEN_TTL` (default 87600h) is only the renewal window; the hard ceiling is `VAULT_SERVICES_TOKEN_MAX_TTL` (default 87600h), see `.env.example` before shortening them. None is a root token: a token with more than its policy is revoked and recreated on the next `up`, and changing a value in `.env` makes the next `up` revoke the token it replaced, by the accessor that `vault-init` recorded on `vault-init-data` (`token-accessors/`, accessors only; a token made before that record existed is not in it: revoke it by hand, see `docs/release-notes.md`), so users' provider API keys survive `docker compose down`/`up` and restarts; only `docker compose down -v` wipes them, and dropping just one of the two Vault volumes leaves it unusable, so remove both), Silo (MinIO-compatible; a one-shot `minio-init` service creates the private `magnet-shared` bucket for the shared folder and one MinIO user per service, `magnet-platform-api`, `magnet-agent-worker`, `magnet-computer-runtime` and `magnet-memory-engine`, with the passwords from `MINIO_PLATFORM_API_PASSWORD`, `MINIO_AGENT_WORKER_PASSWORD`, `MINIO_COMPUTER_RUNTIME_PASSWORD` and `MINIO_MEMORY_ENGINE_PASSWORD`; agent-worker's user reaches only the `step-checkpoints/` prefix, memory-engine's user only reads every shared-file object, and no service uses the MinIO root credentials), and the SPIRE server and agent. Copy `.env.example` to `.env`, fill in every value, then run `pnpm infra:up`. Stop it with `pnpm infra:down`. Postgres creates the `temporal`, `temporal_visibility`, `keycloak` and `magnet` databases on first start via `infra/postgres/init`. The bundled object store (the `minio` service) is [PGSTY Silo](https://github.com/pgsty/silo), the maintained MinIO fork (AGPL-3.0), run as an unmodified upstream image pinned by tag and digest (`docker.io/pgsty/silo:RELEASE.2026-11-12T00-00-00Z`). It keeps MinIO's S3 and `mc admin` APIs, the `MINIO_*` variables and ports 9000/9001, so the service name and settings are unchanged. It is for local/dev use only: Helm and production deployments bring their own S3-compatible store (`SHARED_FILES_S3_*`). To bump it, change the image reference in `docker-compose.yml` and the matching `MINIO_MC_IMAGE` in `.github/workflows/ci.yml` together. The SPIRE agent attests with x509pop and pins the dev CA through `trust_bundle_path` (`infra/spire/agent.conf`). The SPIRE server keeps its data in the `spire-server-data` volume at `/var/lib/spire/server`. Each time the `spire-server` container starts, its entrypoint runs `infra/spire/preflight.sh server` and then starts the server: it resets the server's datastore and keys when the stored bundle lacks the dev CA, and keeps them (with a warning) when it cannot read them; a failed check never stops the server from starting. `docker compose up` runs the one-shot `spire-agent-preflight` service before `spire-agent`; it resets the agent's cached state when its bundle lacks the dev CA, but keeps it (with a warning, exit 0) when it cannot read that state or when the agent using the volume is running. `pnpm --filter @magnet/infra test` checks the compose file statically: pinned tags, no literal secrets, and every variable listed in `.env.example`. The application services also run under Compose: plain `docker compose up -d --build` runs the one-shot `migrate` service and starts the default stack; the opt-in service (channel-gateway) needs `--profile apps`, the Temporal web UI needs `--profile temporal-ui`, an experimental lighter stack without the object store and the computer feature is `docker compose -f docker-compose.yml -f deploy/compose/light.yml up -d` (Compose 2.24 or later; see the header of `deploy/compose/light.yml`; SPIRE stays; back it up with `deploy/backup/backup.sh --light`, #1017), and `docker compose --profile tools run --rm seed-agent` seeds a dev agent. Their definitions are generated into `deploy/compose/services.generated.yml` from `deploy/services.yaml`, so do not edit that file by hand.

## Self-host from a clean checkout

### A. Docker Compose

1. `cp .env.example .env` and fill in every value. Published ports bind to `127.0.0.1` by default (`MAGNET_BIND_ADDR`, see `.env.example`): do not expose this stack directly to the internet (Docker bypasses ufw); put a reverse proxy with TLS in front of 5173, 4000 and 8080, or set `MAGNET_BIND_ADDR` only when a browser on another host must reach them. Most internal gRPC ports, SPIRE and the egress proxy are not published; the agent-registry, model-gateway and memory-engine gRPC ports (4101-4103) stay published on loopback for `dev:all`.
2. `docker compose up -d --build` starts the infrastructure, re-applies the idempotent role/database bootstrap (`infra/postgres/init/01-databases.sh`) via the one-shot `db-bootstrap` service (so an existing `postgres18-data` volume picks up role changes such as `CREATEDB` on `magnet`, which initdb scripts would otherwise only apply to an empty volume), applies `db/migrations` via the one-shot `migrate` service, generates dev mTLS material with the one-shot `tls-init` service, then starts the default application services (including policy-guard and computer-runtime). Production mode: `docker compose --env-file .env --env-file deploy/compose/production.env up -d --build` sets `NODE_ENV=production` (`MAGNET_INSECURE_DEV_AUTH` is off in both modes: every service serves mTLS and every caller presents a SPIFFE certificate); the file's header lists the `.env` values production needs. **Compose production mode is not supported for internet-facing or multi-user use**: it only turns on the Node production checks; Vault (one 10-year services token shared by three services, scoped to users' secrets but not per service; a TLS listener on 8210 with a dev-CA cert from `tls-init` serves `vault-init`, the healthcheck and, since #819, model-gateway, oauth-broker and egress-proxy (`VAULT_ADDR=https://vault:8210`; they trust only that dev CA: `VAULT_CACERT` for the Rust services, `NODE_EXTRA_CA_CERTS` for model-gateway), and there is no plain-HTTP listener any more: the former 8200 listener is removed and nothing publishes 8200 (#819; `pnpm dev:all` reaches Vault on the published TLS port 8210 and trusts the Compose dev CA, `<MAGNET_TLS_DIR>/ca.crt`, so run `pnpm infra:up` first, which creates it); the server itself runs as the non-root `vault` user since #819, after the one-shot `vault-volume-init` chowns the `vault-data` volume, which also migrates a volume a root-run Vault created, and `vault-init` hands the unseal key file to that user; the unseal key still sits in `vault-init-data`, so host root can still make a Vault root token with `vault operator generate-root`; since #1020 the initial root token is no longer stored, `vault-init` makes a short-lived root token from the unseal key on each `up` and revokes it when it exits, and an install with an old `root-token` file has the token revoked and the file deleted on the next `up`), Keycloak (production mode runs `start`, not `start-dev`, but serves plain HTTP and needs `KC_HOSTNAME` set to a full URL in `.env`), the privileged computer-runtime and spire-agent's Docker-socket mount (an accepted risk, explained in the comment above `spire-agent` in `docker-compose.yml`) stay dev-grade (#787). Use the Helm chart for such deployments, and never set `MAGNET_BIND_ADDR` to a non-loopback address in `deploy/compose/production.env`. An experimental, untested opt-in override runs computer-runtime without `privileged: true` (`/dev/kvm` plus a short capability list): `docker compose -f docker-compose.yml -f deploy/compose/computer-runtime-unprivileged.yml up -d` (see the comments in that file; the default stays privileged). In production mode the one-shot `bind-guard` service refuses a non-loopback `MAGNET_BIND_ADDR` (also one from `.env`): it exits 1 and no service that publishes a port starts (#819); only empty, `127.x.x.x`, `::1` and `localhost` pass, and there is no opt-out. **Upgrading an existing Keycloak (Compose and Helm):** `docker compose up` now runs the one-shot `keycloak-realm-security` service and the Helm chart a post-install/post-upgrade hook Job (`realmSecurity.enabled`), both running the script below through `infra/keycloak-upgrade/apply-realm-security-retry.sh` (it retries while Keycloak starts and passes exit 2, 3 and 4 through), so no manual step is needed; if the realm is stricter or unreadable that service/Job fails (exit 3/4) and changes nothing. The manual commands remain for `--force`. Keycloak keeps its realm in Postgres and `--import-realm` skips a realm that already exists, so the brute-force lockout and password policy in `infra/keycloak/magnet-realm.json` apply to fresh installs only. Apply them once to an existing deployment with `docker compose exec -T keycloak sh -s < infra/keycloak-upgrade/apply-realm-security.sh` (Helm: `kubectl -n <ns> exec -i <keycloak-pod> -- env KC_URL=http://localhost:8080/auth sh -s < infra/keycloak-upgrade/apply-realm-security.sh`). It is idempotent and prints the resulting values. It never weakens a stricter realm: if the realm already has a stricter lockout or password policy it changes nothing and exits 3; re-run with `--force` (after `sh -s`, e.g. `sh -s -- --force`) or `KC_ALLOW_WEAKER=1` (`true` also works; any other value does not force) to apply the values anyway. If it cannot read the realm's current values it changes nothing and exits 4. The script also hardens the `master` realm (#933; it holds the admin accounts) with the same values, reading both realms before changing either (`KC_REALMS`, names of `[A-Za-z0-9._-]` only, overrides the list and makes `KC_REALM` ignored); a stricter or unreadable `master` realm stops the run with nothing changed. Confirm with `GET /admin/realms/magnet` and `GET /admin/realms/master` (`bruteForceProtected: true`). The password policy only affects passwords set after that; existing short passwords stay valid until changed. **Upgrading an existing deployment to NULL-action fail-closed grants (#832):** after the migrations (`docker compose run --rm migrate`) and before policy-guard serves traffic, run `infra/policy-upgrade/check-null-grant-actions.sql` as the Postgres admin role (`docker compose exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet' < infra/policy-upgrade/check-null-grant-actions.sql`); it must exit 0, otherwise every action of the tools it lists is blocked with `action_not_granted`. **Before a release that changes `FIRST_PARTY_ACTION_RENAMES` or removes a seed action**, also run `db/checks/stored-first-party-actions.sql` and `db/checks/stored-tool-actions.sql` (`docker compose exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet' < db/checks/stored-first-party-actions.sql`); read-only, they must return no rows (see `db/checks/README.md`, #841, #861). See [services/policy-guard/README.md](services/policy-guard/README.md#grants-without-an-action-list).
   `tls-init` creates a throw-away dev CA, per-service certificates (each with SPIFFE id `spiffe://magnet.local/<service>`) and the policy-guard signing key under `MAGNET_TLS_DIR` (default `infra/tls/dev`, git-ignored) when they are missing, and hands each service directory to the uid that image runs as (Node services: 10001; Rust: 65532). It re-applies ownership on every run so an older all-65532 tree still works without `down -v`. Certificate contents are left alone when present; to regenerate, delete the directory (it is root-owned, so `sudo rm -rf infra/tls/dev`). Hand-provided material that lacks `ca.crt`/`ca.key` makes `tls-init` fail with a message saying so; supply every file or remove the directory.
   To stamp the platform-api and web-app images with a version, set `MAGNET_GIT_SHA` and `MAGNET_BUILT_AT` when building, for example
   `MAGNET_GIT_SHA=$(git rev-parse HEAD) MAGNET_BUILT_AT=$(TZ=UTC git log -1 --format=%cd --date=format-local:%Y-%m-%dT%H:%M:%SZ) docker compose up -d --build`. Without them the version banner stays off.
   agent-runtime reaches policy-guard at `https://policy-guard:4201` with its own client certificate, so `send_agent_message` works on the default stack.

   computer-runtime runs the real Firecracker driver by default: it needs `/dev/kvm` on the host (its container is privileged) and the agent VM image. Build the image once with `pnpm vm:image:dev` (it runs `tls-init` first and bakes the dev policy-guard key-set root public key into the image under `.agent-vm-image/`; see [deploy/agent-vm/firecracker/README.md](deploy/agent-vm/firecracker/README.md) for the tools it needs). On a host without KVM set `VM_DRIVER=fake` and `COMPUTER_VMS_AVAILABLE=false` in `.env` together (under Compose the flag does not follow the driver automatically; a blank flag means `true`): computer-runtime then starts no real VMs and agents are not offered computer tools. Run `pnpm vm:image:dev` before the first `docker compose up`: otherwise Docker creates `.agent-vm-image` root-owned and `pnpm vm:image:dev` stops with a chown hint. Without KVM or the image (and `VM_DRIVER` unset) computer-runtime stops at startup while the rest of the stack runs; nothing waits for it. platform-api, agent-runtime, agent-worker and policy-guard all point at it; set `COMPUTER_TICKET_SECRET` in `.env` (at least 32 characters).

   Long-running services default to restart policy `no`, except spire-agent, which defaults to `on-failure:5` (at most 5 retries after a failure); so the stack stays down after a Docker restart or host reboot; a deployment sets `MAGNET_RESTART_POLICY=unless-stopped` in `.env` so the stack comes back on its own. With it set, a service that cannot start (for example computer-runtime without KVM) keeps restarting until you fix the cause, here by setting `VM_DRIVER=fake`.

3. First run: Compose enforces the destination gate for every tool call, not only VM egress. Add the sites your agents use under Allowed sites in Settings, or approve the cards that appear, before running unattended or routine agents; a call to a host that is neither allowed nor approved asks first. Web search needs `api.search.brave.com` allowed or approved. The VM system allowlist (`EGRESS_VM_SYSTEM_ALLOWLIST`) defaults to `deb.debian.org,deb.nodesource.com`. To roll back, set `vmGateMode.compose` in `deploy/services.yaml` and the Guard's `GATE_MODE` (policy-guard env) to the same mode, `shadow` or `off`, then run `pnpm deploy:gen`. To let agent VMs reach a private host, set `EGRESS_VM_PRIVATE_HOST_ALLOWLIST` in `.env` to exact lowercase `host:port` entries, for example `magnet.home.arpa:443`. Matching is exact: another port or the IP literal is not opened. To trust a private CA, set `EGRESS_EXTRA_CA_CERTS_HOST_PATH` (egress-proxy) and/or `COMPUTER_VM_EXTRA_CA_CERTS_HOST_PATH` (computer-runtime) in `.env` to a PEM file of CA certificates, for example the `rootCA.pem` that mkcert writes. Use a certificate-only file: a file with a private key stops the service at startup. All three settings are off by default.

4. Optional: `docker compose --profile apps up -d --build` adds the opt-in channel-gateway service. connector-runner and egress-proxy are in the default stack, with `WEB_SEARCH_PROVIDER` defaulting to `brave` on platform-api, agent-runtime and connector-runner: web search stays off for each user until they add their own Brave Search key in Settings > Account > Web search, and Remove there turns it off again. Helm defaults to `brave` on the same three services; in Compose an empty `WEB_SEARCH_PROVIDER` also falls back to `brave`, and a deployment with no provider at all hides the Settings row and does not offer agents `web_search`. tool-mcp-registry is in the default stack (own `magnet_tool_registry` role; agent-runtime and platform-api both get `TOOL_REGISTRY_URL` over mTLS, so agents have the tool catalogue and `/v1/agents/:id/tools` works; platform-api's client certificate comes from `tls-init` through its `GUARD_TLS_*` variables, and it still starts if the registry is down). `TOOL_REGISTRY_DB_PASSWORD` is required like the other `*_DB_PASSWORD` values: Compose refuses to run without it (there is no dev default), and Helm and `deploy/ci/seed-vault.sh` require it too. Changing it needs no manual `ALTER ROLE`: `db-bootstrap` re-applies the role password on every `up` (`infra/postgres/init/01-databases.sh`), and tool-mcp-registry waits for `migrate`, which waits for `db-bootstrap`. policy-guard starts without its gRPC peers (they connect lazily), but calls that need them fail until they are up. Agent-to-agent messaging (`send_agent_message`) is only offered when agent-runtime has `GUARD_URL` plus `RUNTIME_TLS_*` pointing at a reachable policy-guard; Compose sets them. Helm leaves them unset unless you configure them.

Postgres runs 18 (`pgvector/pgvector:0.8.7-pg18-trixie`) on the `postgres18-data` volume. The cloud deployment paths in `infra/tofu` (CloudNativePG, AWS RDS and GCP Cloud SQL) stay on Postgres 16 for now, so SQL in `db/migrations` must stay 16-compatible until they move.

### B. Kubernetes (providers/none)

Prerequisites: `kubectl`, `helm`, OpenTofu >= 1.10 (`tofu`), and a cluster with a kubeconfig.

1. Install the add-ons (CloudNativePG, Vault, External Secrets). Either apply `infra/tofu/envs/dev` (copy `backend.hcl.example` to `backend.hcl`, then `tofu init -backend-config=backend.hcl && tofu apply`), or apply `infra/tofu/providers/none` directly for a cluster that needs no remote state. The first apply with an in-cluster dev Vault is two-phase; see `infra/tofu/providers/none/README.md`.
2. Seed Vault with every path listed in `deploy/services.yaml` (`secretEnv`, `mtls`, `secretFiles`), the `magnet/migrator/db` DSN and the `magnet/postgres/roles` passwords. `deploy/ci/seed-vault.sh` is the reference implementation: it derives the paths from the manifest and generates throw-away values for the kind smoke test. `magnet/postgres/admin` is written by OpenTofu. platform-api reads its shared-folder S3 credentials from Vault `magnet/platform-api/s3` (`access_key`, `secret_key`).
3. Install the chart:

   ```sh
   deploy/ci/helm-deps.sh
   helm install magnet deploy/helm/magnet -f deploy/helm/magnet/values-selfhost.yaml \
     --set temporal.server.image.tag=<tag of the temporal-server image you pushed>
   ```

   The overlay's Temporal server tag `0.0.0-dev` is a placeholder that no workflow publishes; the render refuses it (#1025).

Read the chart notes printed after install. They contain an ACTION REQUIRED step: the imported Keycloak realm only allows redirect URIs and web origins for `http://localhost:5173`, so add your ingress host to the web-app client in the Keycloak admin console or login through the ingress fails. In these overlays the Node services run with `NODE_ENV=production`, and every service that calls or serves another service uses inter-service mTLS with its certificate from Vault (`magnet/<svc>/tls`); the static web-app has none. Callers present their SPIFFE ID (`spiffe://magnet.local/<service-name>`), which servers check where they keep a caller allowlist.

## Infrastructure as code

- Layout: `deploy/services.yaml` is the single source of truth for every deployable service. `scripts/gen-deploy.mjs` generates the Compose service file and the Helm `values.yaml` from it. `deploy/docker/` holds the Dockerfiles, `deploy/helm/magnet` the chart (overlays `values-saas.yaml`, `values-selfhost.yaml`, `ci/kind-values.yaml`) and `deploy/ci/` the CI scripts. `infra/tofu` holds modules, providers and environments (see `infra/tofu/README.md`).
- Output contract: every provider and env exposes `pg_dsn_secret_ref`, `kubeconfig` (sensitive), `ingress_hostname` and `vault_addr`; `infra/tofu/scripts/check-contract.mjs` enforces it.
- State, encryption and OIDC: environments use an S3 backend (`backend.hcl`, created by `infra/tofu/bootstrap`) with OpenTofu state and plan encryption. CI authenticates to AWS with GitHub OIDC only: role ARNs and the state bucket are repository variables, never secrets. The plan role is trusted for pull requests and the apply role only for its GitHub environment, which must be restricted to `main` and require reviewers (see `infra/tofu/bootstrap/README.md`).
- Vault in CI: `providers/aws` reads its Vault token from `VAULT_TOKEN`, which CI obtains with `hashicorp/vault-action` over GitHub OIDC. Variables: `VAULT_ADDR_STAGING`, `VAULT_ADDR_PROD`, `VAULT_JWT_ROLE_STAGING`, `VAULT_JWT_ROLE_STAGING_PLAN` (read-only, used by the PR plan) and `VAULT_JWT_ROLE_PROD`. Vault must have a `jwt` auth backend at `auth/jwt` bound to `https://token.actions.githubusercontent.com`, with roles bound to `repo:SCD-24/magnet:environment:<env>` (apply) and `repo:SCD-24/magnet:pull_request` (plan); see `infra/tofu/README.md`.
- Deploy workflow variables: `.github/workflows/deploy.yml` runs a `preflight` job and skips `apply-staging` / `apply-prod` with a notice (no failure) when any required variable is empty; image build and digest aggregation still run. Required per environment: staging needs `AWS_APPLY_ROLE_ARN_STAGING`, `TOFU_STATE_BUCKET_STAGING`, `VAULT_ADDR_STAGING` and `VAULT_JWT_ROLE_STAGING`; prod needs `AWS_APPLY_ROLE_ARN_PROD`, `TOFU_STATE_BUCKET_PROD`, `VAULT_ADDR_PROD` and `VAULT_JWT_ROLE_PROD`; `AWS_REGION` is optional (default `eu-central-1`). The preflight job runs outside the GitHub environments, so these must be repository (or organization) variables. Production also requires staging to be configured, since it deploys after it.
- CI jobs in `.github/workflows/infra.yml`: `tofu-static` (fmt, validate, tflint, contract check), `tofu-plan-staging` (sticky plan comment on same-repo pull requests when the plan variables are set, a job summary on forks), `helm` (lint, template, kubeconform and the rendered-secret scan via `deploy/ci/render-chart.sh`) and `smoke-kind` (builds every image, installs the chart on kind against CloudNativePG, dev Vault and External Secrets, checks migrations, readiness and health endpoints, then uninstalls). The `Deploy manifest drift` step in `.github/workflows/ci.yml` fails when generated files are stale. `.github/workflows/deploy.yml` runs on `main` only: it pushes images to ghcr by digest and applies staging, then production, when configured, behind environment approval.
- Adding a service: edit `deploy/services.yaml`, run `pnpm deploy:gen`, commit the regenerated files.

## Database migrations

SQL migrations live in `db/migrations` and are applied in lexical order by `@magnet/db`. Each one runs in its own transaction and is recorded in `public.schema_migrations`. Set `DATABASE_URL` (locally `postgres://magnet:<MAGNET_DB_PASSWORD>@localhost:5432/magnet`; the `magnet` role is created by `infra/postgres/init`), then run `pnpm db:migrate`. Each schema is owned by a NOLOGIN role. The owner, every extra writer role, the allowed SECURITY DEFINER functions and the RLS exemptions per schema are listed in `packages/db/schema-ownership.yaml`, which `packages/db/src/schema-ownership.db.test.ts` checks against the real grants. Login roles and passwords are provisioned by deployment, never in SQL. Tenant tables use forced row-level security keyed on `current_setting('app.user_id')`. There are no down migrations; re-applying is a no-op, which the tests check. The DB and Temporal tests are skipped unless their services are configured; see [Integration tests](#integration-tests).

## Integration tests

The CI job `Integration` (path-filtered) starts the same pinned `pgvector/pgvector` Postgres 18 image as `docker-compose.yml`, creates roles and databases with `infra/postgres/init/01-databases.sh`, migrates from empty, then runs every DB test (including the RLS and migration-ledger tests), the Temporal workflow tests against the cached time-skipping test server, and policy-guard's Rust DB tests. It fails if a service is missing or any test is skipped. Mark `Integration` as a required check next to TypeScript and Rust in branch protection.

The full-stack e2e job (`.github/workflows/full-stack-e2e.yml`) brings up the whole compose stack and runs `infra/agent-guard-e2e.test.ts`. It runs on PRs and pushes that touch `agent-worker`, `agent-runtime`, `policy-guard`, `crates`, `proto`, SPIRE config, compose or `packages`, nightly, and via `workflow_dispatch`. To run it locally, use an isolated compose project so the dev stack is not touched:

```sh
export COMPOSE_PROJECT_NAME=magnet-e2e MAGNET_TLS_DIR="$(mktemp -d)" VM_DRIVER=fake COMPUTER_VMS_AVAILABLE=false
docker compose up -d --build
# once agent-runtime and agent-worker are healthy:
VITEST_SUITE=integration REQUIRE_INTEGRATION_SERVICES=1 TEMPORAL_TEST_SERVER=1 \
  DATABASE_URL=... SHARED_FILES_S3_ENDPOINT=http://localhost:9000 \
  SHARED_FILES_S3_ACCESS_KEY=... SHARED_FILES_S3_SECRET_KEY=... \
  pnpm --filter ./infra exec vitest run --no-passWithNoTests agent-guard-e2e.test.ts
docker compose down -v
```

`DATABASE_URL` and the MinIO credentials (`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`) come from your `.env`.

The scoped-user test (`packages/db/src/minio-scoped-users.db.test.ts`) also needs the four `MINIO_*_PASSWORD` variables, the MinIO root credentials, and `MINIO_MC_IMAGE`, an image holding `mc` (the pinned `docker.io/pgsty/silo` image from `docker-compose.yml`, which bundles `mcli` and an `mc` symlink) in which it re-runs `infra/minio/bootstrap-buckets.sh`. The end-to-end tests run as `magnet-platform-api` (`SHARED_FILES_S3_ACCESS_KEY` / `_SECRET_KEY`), the checkpoint test, and the worker the core-flow harness starts (with `MINIO_AGENT_WORKER_PASSWORD`), as `magnet-agent-worker`.

Before merging, run the whole local gate with `pnpm gate --pr <n>` and verify it with `pnpm gate:verify <n>`; see [merge gate](docs/conventions/merge-gate.md).

Run it locally:

1. Copy `.env.example` to `.env` and fill it in.
2. `pnpm infra:up`
3. `set -a; . ./.env; set +a`
4. `export DATABASE_URL=postgres://magnet:$MAGNET_DB_PASSWORD@localhost:5432/magnet`
5. `pnpm test:integration`

The test runners (`scripts/run-tests.mjs` and `scripts/test-integration.mjs`) never run against the database named in `DATABASE_URL`. They derive a dedicated `<db>_test` database from it (a name that already ends in `_test` is used as is). For `magnet` that is `magnet_test`. When it is missing, the runners create it from `template1` and migrate it; `CREATEDB` is needed only for that creation, and the `magnet` role has it. `docker compose up` runs the one-shot `db-bootstrap` service, which re-runs `infra/postgres/init/01-databases.sh` and so creates `magnet_test` on existing volumes as well as fresh ones. If creation fails because the role lacks `CREATEDB`, create the database by hand: `docker compose exec postgres psql -U postgres -c 'CREATE DATABASE magnet_test OWNER magnet'`.

This needs the Rust toolchain. The first run downloads the Temporal test server; set `TEMPORAL_TEST_SERVER_DIR` to reuse a directory. The runner sets `REQUIRE_INTEGRATION_SERVICES=1`, so nothing skips silently. Naming rule: a Vitest suite that needs Postgres, MinIO or the Temporal test server lives in `<name>.db.test.ts` (or `<name>.temporal.test.ts` when it needs only Temporal); every other `*.test.ts` is a unit suite and must not touch services. `pnpm test` is the unit run: parallel, service variables stripped, `VITEST_SUITE=unit`, so `*.db.test.ts` / `*.temporal.test.ts` never run. `pnpm test:integration` runs only those suites (`VITEST_SUITE=integration`) plus the Rust integration targets of policy-guard and computer-runtime, so each suite runs exactly once. `pnpm test -- path/x.db.test.ts` runs that package in integration mode with `DATABASE_URL` set to the derived `<db>_test` database (created and migrated first, as above) and your other environment variables unchanged. There are no down migrations; idempotence means re-applying is a no-op. policy-guard's Rust DB tests log in as the `magnet_policy_guard` login with `POLICY_GUARD_DB_PASSWORD`, run `SET ROLE` to `GUARD_TEST_DB_ROLE` (default `magnet_policy_guard`) on every connection, and fail unless that role is neither superuser nor `BYPASSRLS`; seeding uses `DATABASE_URL` as `magnet`. See [policy-guard](services/policy-guard/README.md#tests).

## Rust services

The Cargo workspace (`Cargo.toml`) holds seven crates under `crates/` (`action-hash`, `call-shape`, `devflow`, `exec-token`, `guard-proto`, `service-kit`, `token-verify`) and five services under `services/`: `policy-guard`, `egress-proxy`, `oauth-broker`, `vm-daemon` and `computer-runtime`. Each service reads `PORT`, `GRPC_PORT` and `LOG_LEVEL` from env. Run one with `cargo run -p policy-guard`. `pnpm lint` runs `cargo fmt --check` and `cargo clippy -D warnings`. `pnpm test` runs `cargo test --workspace`.

## Protobuf contract

`proto/guard/v1` defines the Policy Guard contract: the `PolicyGuard` and `KeyDistribution` services and `DelegationStartInput`. It is linted by `buf lint` as part of `pnpm lint`. TypeScript code is generated into `packages/guard-proto/src/gen` and committed. Regenerate it with `pnpm proto:gen` after editing a `.proto`. Rust code is generated at build time by `crates/guard-proto/build.rs`.

## Documentation

See [docs/](docs/). To connect Linear, GitLab, Notion, Atlassian or Slack with a token, see [Connect a vendor's MCP server](docs/connectors.md). To set the license key and keep it out of database logs, see [License key](docs/license.md).

## License

Magnet is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). It is free
for noncommercial use. Commercial use needs a paid license: see [COMMERCIAL.md](COMMERCIAL.md) for
who needs one, the free evaluation and the free license for small companies. The [NOTICE](NOTICE)
file carries the required copyright line. Third-party components keep their own licenses. To report
a vulnerability, see [SECURITY.md](SECURITY.md).
