# Self-hosting

Two ways to run Magnet from a clean checkout: Docker Compose (development and single-user use) and
Kubernetes with the Helm chart.

Docker Compose is for development and single-user, loopback-only use. It is not supported for
internet-facing or multi-user use. See [Compose production mode](#compose-production-mode).

## A. Docker Compose

### One-command local install (Linux)

On one Linux machine with Docker, from a checkout:

```sh
deploy/install.sh local
```

Local mode has run end to end on Fedora 45 (bare metal, with KVM).

It runs a preflight first and lists every problem at once (nothing is written or started if there is one): Linux,
x86-64 or ARM 64-bit, Docker with a reachable daemon, Compose 2.20 or newer, `/dev/kvm`, disk, memory, every host
port the stack publishes, and Magnet volumes of this checkout's Compose project left without an `.env`. Then it writes
`.env` with `deploy/env-gen.sh` and starts the stack on `http://localhost:5173/` (production mode, loopback only,
plain HTTP; not for a server other people reach). Pass `--no-kvm` to install without agent computers (needed on ARM
today). `--preflight-only` only checks; `--no-start` only writes `.env`. After the start the installer waits up to
900 seconds for every service to be healthy (`MAGNET_LOCAL_WAIT_S` changes that); `--no-wait` returns at once, and
you check with `deploy/status.sh --local --wait 300`.

**Agent computers need x86_64.** The agent VM image is x86-64 only, so agent computers currently need an x86_64 host
with KVM. On an ARM host (aarch64/arm64) the preflight stops before anything is written or built; with `--no-kvm` the
install goes on without agent computers and builds no agent VM image.

**`COMPOSE_PROJECT_NAME`.** When set (in the environment or `.env`) it must be a valid Compose project name: lowercase
letters, digits, `-` and `_`, starting with a letter or digit. The installer refuses any other value (an uppercase one
included) before it writes anything; it does not lowercase it for you.

**Agent VM image.** There is no downloadable image yet. When there is none at `.agent-vm-image/dev` (or
`AGENT_VM_IMAGE_DIR`/`VM_IMAGE_VERSION`), the installer builds it after writing `.env` and before starting the stack:
the same steps as `pnpm vm:image:dev` (it runs `tls-init`, then `scripts/agent-vm-image.sh`), without Node or pnpm.
It takes several minutes and downloads the pinned Firecracker kernel. The build needs `fakeroot` (unless run as root),
`mkfs.ext4` (e2fsprogs), `curl`, `tar`, `sha256sum` and `truncate`; the preflight names the missing ones
(Debian or Ubuntu: `sudo apt install fakeroot e2fsprogs curl`; Fedora: `sudo dnf install fakeroot e2fsprogs curl`).
A later run finds the image and builds nothing; to rebuild it, run `pnpm vm:image:dev` or remove `.agent-vm-image/dev`.

**First account.** Open `http://localhost:5173/` and use **Register** on the sign-in page. Local mode has no
`--create-user`; see the first-account rule below.

**Agent computer size.** Agent computers default to 2 GiB RAM, 2 vCPUs and a sparse 100 GiB workspace; the installer
asks, or set `--agent-mem-mib` / `--agent-vcpus` / `--agent-workspace-gib`. See
[Agent computer size](#agent-computer-size) for the max a user may choose and when the installer asks.

**Images.** `local` uses the published images (x86-64 and ARM 64-bit, `ghcr.io/scd-24/magnet-*`, built by
`.github/workflows/publish-images.yml`) when this checkout has them, so there is no first build. The preflight says
which it will do, and why when it builds instead:

- A clean checkout of a release tag (`v1.2.3`) pulls that tag; a clean checkout of any other commit pulls
  `sha-<commit>`, which CI pushes for every commit of `main`.
- If the images cannot be pulled (not published for that commit, no network, or the registry is private and you are
  not logged in: `docker login ghcr.io` with a `read:packages` token), it says so and builds every image from the
  checkout, as before. A pulled install records `MAGNET_IMAGE_TAG` in `.env`; a built one records nothing. On an upgrade
  to a newer published tag it moves `MAGNET_IMAGE_TAG` to that tag (and says so); every other value stays.
- A release tarball (no git history) or a checkout with uncommitted changes to tracked files always builds.
- `--build` always builds from the checkout and never pulls. `--pull --image-tag TAG` requires the published images
  of `TAG` (a release tag, `sha-<40 hex>`, or any other pinned tag) and stops, with nothing written, if one is missing.

The web-app image reads its URLs from `.env` when its container starts, so local mode pulls it too; the domain install
(`--domain`) is unchanged and still builds it, because it bakes the domain in.

`deploy/env-gen.sh` is the `.env` generator. On the first run it creates every secret. On an upgrade, run
`deploy/install.sh local` again (or `deploy/env-gen.sh`): it adds only the keys the file lacks and never changes a
value that is there. `deploy/env-gen.sh --check` lists missing keys and writes nothing. Check the stack with
`deploy/status.sh --local`.

The first account created on a local install becomes its admin and is approved at once (`MAGNET_FIRST_USER_ADMIN=1`,
which `env-gen.sh` writes to a new local `.env` only). Every later account waits for approval. Register that first account yourself as soon as the install finishes,
especially on a shared host: whoever signs up first gets the admin role and keeps it. The rule is described
under [Sign-in and approval](development.md#sign-in-and-approval); it needs no mail server and never applies to a
domain install.

Not done yet: the agent VM image is not downloadable (the installer builds it, or use `--no-kvm`), and whether the images are readable
without a login depends on the package visibility in GitHub, which is a repository setting this change does not make.

### 1. Env file and published ports

Run `cp .env.example .env` and fill in every value, or generate it with `deploy/env-gen.sh`.

- Published ports bind to `127.0.0.1` by default (`MAGNET_BIND_ADDR`, see `.env.example`).
- Do not expose this stack directly to the internet (Docker bypasses ufw). Put a reverse proxy with TLS
  in front of 5173, 4000 and 8080. Set `MAGNET_BIND_ADDR` only when a browser on another host must
  reach them.
- Each default application service publishes its HTTP port at that address (4000 to 4240 and 5173, see
  [Ports](development.md#ports)), egress-proxy's 4210 included. So do Postgres, Keycloak, Temporal, Vault
  and the object store: a non-loopback `MAGNET_BIND_ADDR` exposes all of them on that address, not only
  5173, 4000 and 8080. Production mode refuses such an address.
- The agent-registry, model-gateway and memory-engine gRPC ports (4101-4103) are published too, for
  `dev:all`. The other gRPC and internal ports, the egress-proxy proxy ports (4212, and 4213 for agent
  computers) and SPIRE are not published.

### 2. Start the stack

`docker compose up -d --build` does this. The order comes from `depends_on`; steps that do not depend on
each other can overlap:

1. Generates dev mTLS material and the Postgres certificate with the one-shot `tls-init` service, and runs
   `bind-guard`. Postgres, Keycloak and Vault wait for both.
2. Starts the infrastructure.
3. Re-applies the idempotent role/database bootstrap (`infra/postgres/init/01-databases.sh`) via the
   one-shot `db-bootstrap` service. An existing `postgres18-data` volume then picks up role changes such
   as `CREATEDB` on `magnet`, which initdb scripts would otherwise only apply to an empty volume.
4. Applies `db/migrations` via the one-shot `migrate` service.
5. Starts the default application services, including policy-guard and computer-runtime.

`MAGNET_INSECURE_DEV_AUTH` is off in both modes: every service serves mTLS and every caller presents a
SPIFFE certificate.

Postgres runs 18 (`pgvector/pgvector:0.8.7-pg18-trixie`) on the `postgres18-data` volume. Compose,
CloudNativePG, AWS RDS and GCP Cloud SQL all run Postgres 18. See `infra/tofu/modules/postgres/variables.tf`
(`postgresql:18.7`), `infra/tofu/providers/aws/main.tf` (`engine_version = "18"`) and
`infra/tofu/providers/gcp/main.tf` (`POSTGRES_18`). The Compose Postgres runs with `max_connections=300`
(`docker-compose.yml`).

#### Compose production mode

Production mode sets `NODE_ENV=production`:

```sh
docker compose --env-file .env --env-file deploy/compose/production.env up -d --build
```

The file's header lists the `.env` values production needs.

Compose production mode is not supported for internet-facing or multi-user use. It only turns on the
Node production checks. These parts stay dev-grade:

- Vault. Each Vault client (model-gateway, oauth-broker, egress-proxy) has its own least-privilege token
  (see [development](development.md#vault)). Vault in Compose is still dev-grade because the tokens
  live 10 years by default (`VAULT_SERVICES_TOKEN_TTL` and `VAULT_SERVICES_TOKEN_MAX_TTL`, 87600h) and
  the old shared token can still read every user's secrets until the operator sets
  `VAULT_REVOKE_SHARED_TOKEN=1`.
  - A TLS listener on 8210 with a dev-CA cert from `tls-init` serves `vault-init`, the healthcheck,
    model-gateway, oauth-broker and egress-proxy (`VAULT_ADDR=https://vault:8210`). They trust only that
    dev CA: `VAULT_CACERT` for the Rust services, `NODE_EXTRA_CA_CERTS` for model-gateway.
  - There is no plain-HTTP listener, and nothing publishes 8200. `pnpm dev:all` reaches Vault on the
    published TLS port 8210 and trusts the Compose dev CA, `<MAGNET_TLS_DIR>/ca.crt`, so run
    `pnpm infra:up` first, which creates it.
  - The server runs as the non-root `vault` user. The one-shot `vault-volume-init` chowns the
    `vault-data` volume, which also migrates a volume that a root-run Vault created. `vault-init` hands
    the unseal key file to that user.
  - The unseal key sits in `vault-init-data`, so host root can make a Vault root token with
    `vault operator generate-root`.
  - The initial root token is not stored. `vault-init` makes a short-lived root token from the unseal
    key on each `up` and revokes it when it exits. An install with an old `root-token` file has the
    token revoked and the file deleted on the next `up`.
- Keycloak. Production mode runs `start`, not `start-dev`, but serves plain HTTP and needs
  `KC_HOSTNAME` set to a full URL in `.env`.
- computer-runtime and spire-agent. The privileged computer-runtime and spire-agent's Docker-socket
  mount stay dev-grade. The Docker socket is root on the host. This is an accepted risk, explained
  in the comment above `spire-agent` in `docker-compose.yml`.

Use the Helm chart for such deployments (part B). The docs record no install of the chart on a real cluster, so treat it as unverified; see [What is supported](../README.md#what-is-supported). Never set `MAGNET_BIND_ADDR` to a non-loopback address in
`deploy/compose/production.env`. In production mode the one-shot `bind-guard` service refuses a
non-loopback `MAGNET_BIND_ADDR` (also one from `.env`): it exits 1 and no service that publishes a port
starts. Only empty, `127.x.x.x`, `::1` and `localhost` pass, and there is no opt-out.

An experimental, untested opt-in override runs computer-runtime without `privileged: true` (`/dev/kvm`
plus a short capability list). The default stays privileged. See the comments in that file.

```sh
docker compose -f docker-compose.yml -f deploy/compose/computer-runtime-unprivileged.yml up -d
```

#### Dev TLS material

`tls-init` creates a throw-away dev CA, per-service certificates (each with SPIFFE id
`spiffe://magnet.local/<service>`) and the policy-guard signing key under `MAGNET_TLS_DIR` (default
`infra/tls/dev`, git-ignored) when they are missing.

- It hands each service directory to the uid that image runs as (Node services: 10001; Rust: 65532).
- It re-applies ownership on every run, so an older all-65532 tree still works without `down -v`.
- Certificate contents are left alone when present. To regenerate, delete the directory. It is
  root-owned, so `sudo rm -rf infra/tls/dev`.
- Hand-provided material that lacks `ca.crt`/`ca.key` makes `tls-init` fail with a message saying so.
  Supply every file or remove the directory.

agent-runtime reaches policy-guard at `https://policy-guard:4201` with its own client certificate, so
`send_agent_message` works on the default stack.

#### Database TLS

The bundled Postgres serves TLS, and every Magnet database client checks it:

- **Server.** `tls-init` issues a server certificate from the dev CA (`postgres/` under `MAGNET_TLS_DIR`, names
  `postgres`, `localhost`, `127.0.0.1`). The container copies the key to its own directory with owner `postgres`
  and mode 0600 before it starts, so a Windows or other bind mount works. Postgres offers the groups
  `X25519MLKEM768:X25519:prime256v1`, hybrid post-quantum group first, with TLS 1.2 as the minimum version.
  A leading `?` on the list makes OpenSSL ignore a name it does not know instead of refusing to start; the
  cost is a silent fall back to classical groups, which checklist step 3 below catches.
- **Clients.** Every `DATABASE_URL` (the services, `migrate`, `seed-agent`) ends in
  `?sslmode=verify-full&sslrootcert=/var/run/magnet/tls/bundle.pem`, and `db-bootstrap` uses
  `PGSSLMODE=verify-full` with the dev CA. The host name must stay `postgres`, as in the certificate. The Rust
  services need an image built with TLS support for sqlx (PQC-5b).
- **Not covered.** Temporal and Keycloak connect to the same Postgres as before, and their settings are
  unchanged. Roles, grants and migrations are unchanged. `pnpm dev:all` keeps its plain `localhost` URLs.
- **Existing installs.** `tls-init` issues the Postgres certificate on the next `up`, because the file is missing.
  Postgres and every database client restart, so running tasks fail.
- **Certificate lifetime.** The Postgres dev certificate is issued for 365 days. `tls-init` reissues it on `up` once
  it no longer verifies, so run `up` at least once a year (any routine upgrade does); an expired certificate makes
  every `verify-full` client refuse the connection.

Three variables in the host `.env` switch it (all are commented out in `.env.example` with their defaults):

| Variable               | Values                      | Default                              |
| :--------------------- | :-------------------------- | :----------------------------------- |
| `MAGNET_PG_SSL`        | `on`, `off`                 | `on`                                 |
| `MAGNET_DB_SSLMODE`    | `verify-full`, `disable`    | `verify-full`                        |
| `MAGNET_PG_SSL_GROUPS` | an OpenSSL group list       | `?X25519MLKEM768:X25519:prime256v1`  |

Set them in `.env` only. `deploy/compose/production.env` is loaded after `.env`, so it must **not** set them
(a test checks this); a value there would win over the revert below.

**Revert** to plaintext, with no rebuild (from the repository root):

```sh
printf '\nMAGNET_PG_SSL=off\nMAGNET_DB_SSLMODE=disable\nMAGNET_PG_HBA_FILE=/var/lib/postgresql/18/docker/pg_hba.conf\n' >> .env && $C up -d
```

`$C` is defined in the checklist below. The `MAGNET_PG_HBA_FILE` line puts enforcement (next section) back to
the image's own file; it is harmless when enforcement was never turned on.

**Enforcement (off by default).** `infra/postgres/pg_hba.conf` trusts connections from inside the Postgres container
(the local socket, `127.0.0.1` and `::1`). It lets `temporal` and `keycloak` connect with a password only
(`scram-sha-256`, from any address, with or without TLS), because they have no TLS yet (a follow-up). It requires TLS
(`hostssl`, `scram-sha-256`) for every other role connecting from another host, and refuses plaintext TCP from
those hosts. The TLS rule lists no role names, so it also covers the superuser that `db-bootstrap` uses and roles
added later. It needs
`MAGNET_DB_SSLMODE=verify-full` (the default). Turn it on only after checklist steps 1 to 4 show every Magnet role
on TLS:

```sh
printf '\nMAGNET_PG_HBA_FILE=/etc/magnet/pg_hba.conf\n' >> .env && $C up -d postgres
```

Turn it off with `printf '\nMAGNET_PG_HBA_FILE=/var/lib/postgresql/18/docker/pg_hba.conf\n' >> .env && $C up -d postgres`
(a later line in `.env` wins), or delete the line you added. A wrong path or a syntax error in the file stops
Postgres from starting. `pg_isready`, the health check, says "accepting" even when the file rejects a login, so
health does not prove access: use step 6 below.

**Check it after an upgrade** (from the repository root, bash; nothing here prints a password):

```sh
C="docker compose --env-file .env --env-file deploy/compose/production.env -f docker-compose.yml -f deploy/compose/proxy.yml"   # add "-f deploy/compose/light.yml" if the install runs the light override (the one update.sh and status.sh take --light for; install.sh has no such option)
PGU="$(grep '^POSTGRES_USER=' .env | cut -d= -f2-)"
NET="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$($C ps -q postgres)")"

# 1. Every Magnet image carries this checkout's sha (expect the same 40 hex as the first line, never "unknown")
git rev-parse HEAD
for id in $($C ps -q); do docker inspect -f '{{.Config.Image}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$id"; done | grep scd-24/magnet | sort -u

# 2. Stack up; one-shots exited 0; no Postgres TLS errors
$C ps -a --format 'table {{.Service}}\t{{.Status}}'
$C logs postgres --since 30m 2>&1 | grep -E 'FATAL|ssl|SSL|could not' | tail -20

# 3. Postgres offers the hybrid group (expect: X25519MLKEM768, then X25519)
docker run --rm --network "$NET" debian:trixie-slim sh -c 'apt-get -qq update >/dev/null && apt-get -qq install -y openssl >/dev/null && openssl version && for g in X25519MLKEM768:X25519 X25519; do echo "client $g:"; openssl s_client -starttls postgres -connect postgres:5432 -groups $g </dev/null 2>&1 | grep -E "Negotiated TLS1.3 group|Protocol *:"; done'

# 4. Every Magnet role is on TLS (expect ssl = t for all magnet* rows; temporal/keycloak may be f)
$C exec -T postgres psql -U "$PGU" -d postgres -Atc "select a.usename, s.ssl, s.version, count(*) from pg_stat_ssl s join pg_stat_activity a using (pid) where a.backend_type='client backend' group by 1,2,3 order by 1"

# 5. (optional, restarts Postgres, running tasks fail) prove the Magnet clients negotiate the hybrid group: server offers ONLY X25519MLKEM768
MAGNET_PG_SSL_GROUPS=X25519MLKEM768 $C up -d postgres && sleep 60 && $C ps -a --format 'table {{.Service}}\t{{.Status}}' && $C exec -T postgres psql -U "$PGU" -d postgres -Atc "select a.usename, s.ssl, count(*) from pg_stat_ssl s join pg_stat_activity a using (pid) where a.backend_type='client backend' group by 1,2 order by 1"
$C up -d postgres   # restore the default list

# 6. (only after 1-4 are good) turn on enforcement, then check that plaintext is refused and TLS works
printf '\nMAGNET_PG_HBA_FILE=/etc/magnet/pg_hba.conf\n' >> .env && $C up -d postgres && sleep 30
docker run --rm --network "$NET" -e PGPASSWORD=not-the-password pgvector/pgvector:0.8.7-pg18-trixie psql "host=postgres user=magnet_policy_guard dbname=magnet sslmode=disable" -c 'select 1' 2>&1 | head -2   # expect: pg_hba.conf rejects connection ... no encryption
docker run --rm --network "$NET" -e PGPASSWORD=not-the-password pgvector/pgvector:0.8.7-pg18-trixie psql "host=postgres user=magnet_policy_guard dbname=magnet sslmode=require" -c 'select 1' 2>&1 | head -2   # expect: password authentication failed (TLS accepted, wrong password)
$C ps -a --format 'table {{.Service}}\t{{.Status}}'
```

Step 6 deliberately uses a wrong password. If a step fails, run the revert line above.

#### Image version

To stamp the images with a version, set `MAGNET_GIT_SHA` and `MAGNET_BUILT_AT` when building. `MAGNET_GIT_SHA` is
the `org.opencontainers.image.revision` label of every image Compose builds (the Node and Rust services, web-app,
the migrator and agent images); platform-api and web-app also show it, with `MAGNET_BUILT_AT`, in the version
banner. For example:

```sh
MAGNET_GIT_SHA=$(git rev-parse HEAD) MAGNET_BUILT_AT=$(TZ=UTC git log -1 --format=%cd --date=format-local:%Y-%m-%dT%H:%M:%SZ) docker compose up -d --build
```

Without them the banner stays off and the revision label reads `unknown`.

#### computer-runtime

computer-runtime runs the real Firecracker driver by default. It needs `/dev/kvm` on the host (its
container is privileged) and the agent VM image.

- `deploy/install.sh local` builds it for you when it is missing ([above](#one-command-local-install-linux)).
  By hand, build the image once with `pnpm vm:image:dev`. It runs `tls-init` first and bakes the dev policy-guard
  key-set root public key into the image under `.agent-vm-image/`. It needs Node 24 and pnpm, a complete `.env`
  (`tls-init` runs through Compose, which reads every service's variables: write it with
  `deploy/env-gen.sh --mode local` or the installer first), and the host tools in
  [deploy/agent-vm/firecracker/README.md](../deploy/agent-vm/firecracker/README.md) (`fakeroot`, e2fsprogs, ...).
- Run `pnpm vm:image:dev` before the first `docker compose up`. Otherwise Docker creates
  `.agent-vm-image` root-owned and `pnpm vm:image:dev` stops with a chown hint.
- On a host without KVM set `VM_DRIVER=fake` and `COMPUTER_VMS_AVAILABLE=false` in `.env` together. Under
  Compose the flag does not follow the driver automatically, and a blank flag means `true`.
  computer-runtime then starts no real VMs and agents are not offered computer tools.
- Without KVM or the image (and `VM_DRIVER` unset) computer-runtime stops at startup while the rest of the
  stack runs. Nothing waits for it.
- platform-api, agent-runtime, agent-worker and policy-guard all point at it. Set `COMPUTER_TICKET_SECRET`
  in `.env` (at least 32 characters).

#### Restart policy

Long-running services default to restart policy `no`, except spire-agent, which defaults to
`on-failure:5` (at most 5 retries after a failure). The stack therefore stays down after a Docker restart
or host reboot.

A deployment sets `MAGNET_RESTART_POLICY=unless-stopped` in `.env` so the stack comes back on its own.
With it set, a service that cannot start keeps restarting until you fix the cause. For computer-runtime
without KVM, the fix is `VM_DRIVER=fake`.

### 3. First run: destination gate

Compose enforces the destination gate for every tool call, not only VM egress.

- Add the sites your agents use under Allowed sites in Settings, or approve the cards that appear, before
  running unattended or routine agents. A call to a host that is neither allowed nor approved asks first.
- Web search needs `api.search.brave.com` allowed or approved.
- The VM system allowlist (`EGRESS_VM_SYSTEM_ALLOWLIST`) defaults to `deb.debian.org,deb.nodesource.com`.
- To roll back, set `vmGateMode.compose` in `deploy/services.yaml` and the Guard's `GATE_MODE`
  (policy-guard env) to the same mode, `shadow` or `off`, then run `pnpm deploy:gen`.
- To let agent VMs reach a private host, set `EGRESS_VM_PRIVATE_HOST_ALLOWLIST` in `.env` to exact
  lowercase `host:port` entries, for example `magnet.home.arpa:443`. Matching is exact: another port or
  the IP literal is not opened.
- To trust a private CA, set `EGRESS_EXTRA_CA_CERTS_HOST_PATH` (egress-proxy) and/or
  `COMPUTER_VM_EXTRA_CA_CERTS_HOST_PATH` (computer-runtime) in `.env` to a PEM file of CA certificates,
  for example the `rootCA.pem` that mkcert writes. Use a certificate-only file: a file with a private
  key stops the service at startup.

All three settings are off by default.

### 4. Optional services and web search

- `docker compose --profile apps up -d --build` adds the opt-in channel-gateway service.
- `docker compose --profile temporal-ui up -d` adds the Temporal web UI on port 8233.
- connector-runner and egress-proxy are in the default stack.
- tool-mcp-registry is in the default stack, with its own `magnet_tool_registry` role. agent-runtime and
  platform-api both get `TOOL_REGISTRY_URL` over mTLS, so agents have the tool catalogue and
  `/v1/agents/:id/tools` works. platform-api's client certificate comes from `tls-init` through its
  `GUARD_TLS_*` variables, and it still starts if the registry is down.
- policy-guard starts without its gRPC peers (they connect lazily), but calls that need them fail until
  they are up.

Web search:

- `WEB_SEARCH_PROVIDER` defaults to `brave` on platform-api, agent-runtime and connector-runner. Web
  search stays off for each user until they add their own Brave Search key in Settings > Account > Web
  search. Remove there turns it off again.
- Helm defaults to `brave` on the same three services. In Compose an empty `WEB_SEARCH_PROVIDER` also
  falls back to `brave`.
- A deployment with no provider at all hides the Settings row and does not offer agents `web_search`.

Database passwords:

- `TOOL_REGISTRY_DB_PASSWORD` is required like the other `*_DB_PASSWORD` values. Compose refuses to run
  without it (there is no dev default). Helm and `deploy/ci/seed-vault.sh` require it too.
- Changing it needs no manual `ALTER ROLE`. `db-bootstrap` re-applies the role password on every `up`
  (`infra/postgres/init/01-databases.sh`), and tool-mcp-registry waits for `migrate`, which waits for
  `db-bootstrap`.

Agent-to-agent messaging (`send_agent_message`) and sub-agents are only available when agent-runtime has
`GUARD_URL` plus `RUNTIME_TLS_*` pointing at a reachable policy-guard. Compose sets them. The Helm chart
sets `RUNTIME_TLS_*` but leaves `GUARD_URL` empty, so both are off there until you set `GUARD_URL` to
`https://policy-guard:4201` in the agent-runtime `env` values.

## B. Kubernetes (providers/none)

Prerequisites: `kubectl`, `helm`, OpenTofu >= 1.10 (`tofu`), and a cluster with a kubeconfig.

1. Install the add-ons (CloudNativePG, Vault, External Secrets). Either apply `infra/tofu/envs/dev`
   (copy `backend.hcl.example` to `backend.hcl`, then
   `tofu init -backend-config=backend.hcl && tofu apply`), or apply `infra/tofu/providers/none` directly
   for a cluster that needs no remote state. The first apply with an in-cluster dev Vault is two-phase;
   see `infra/tofu/providers/none/README.md`.
2. Seed Vault with every path listed in `deploy/services.yaml` (`secretEnv`, `mtls`, `secretFiles`), the
   `magnet/migrator/db` DSN and the `magnet/postgres/roles` passwords.
   - `deploy/ci/seed-vault.sh` is the reference implementation. It derives the paths from the manifest
     and generates throw-away values for the kind smoke test.
   - `magnet/postgres/admin` is written by OpenTofu.
   - platform-api reads its shared-folder S3 credentials from Vault `magnet/platform-api/s3`
     (`access_key`, `secret_key`).
3. Install the chart:

   ```sh
   deploy/ci/helm-deps.sh
   helm install magnet deploy/helm/magnet -f deploy/helm/magnet/values-selfhost.yaml \
     --set temporal.server.image.tag=<tag of the temporal-server image you pushed>
   ```

   The overlay's Temporal server tag `0.0.0-dev` is a placeholder that no workflow publishes. The render
   refuses it (#1025).

Read the chart notes printed after install. They contain an ACTION REQUIRED step: the imported Keycloak
realm only allows redirect URIs and web origins for `http://localhost:5173`. Add your ingress host to the
web-app client in the Keycloak admin console, or login through the ingress fails.

In these overlays the Node services run with `NODE_ENV=production`. Every service that calls or serves
another service uses inter-service mTLS with its certificate from Vault (`magnet/<svc>/tls`). The static
web-app has none. Callers present their SPIFFE ID (`spiffe://magnet.local/<service-name>`), which servers
check where they keep a caller allowlist.

## Single server with TLS

`deploy/proxy/` is a Caddy reverse proxy for a single-server Compose install. It terminates TLS and
publishes an allow-list of routes. See [deploy/proxy/README.md](../deploy/proxy/README.md). For backups,
see [deploy/backup/README.md](../deploy/backup/README.md): the first backup is manual, and a daily job with
`--max-age-days 30` (30-day retention) is yours to schedule ("Scheduled backup" there). Helm installs have no backup mechanism.

`deploy/install.sh`, `deploy/update.sh`, `deploy/status.sh` and `deploy/uninstall.sh` install and manage
that setup. **The installer has run end to end on a real host.** It is still a preview. The "Not
verified" section of `deploy/proxy/README.md` lists what is untested.

### Install options

```sh
deploy/install.sh --domain magnet.example.com [--no-kvm] [--public-ip IP] [--skip-dns-check] \
  [--pull --image-tag TAG] [--create-user EMAIL [--name "First Last"]]
```

Both `deploy/install.sh --domain ...` and `deploy/install.sh local` also take the agent computer size options below.

The checks the script makes, the files it writes and what it refuses are in
[deploy/proxy/README.md](../deploy/proxy/README.md#install-with-deployinstallsh-s4). This section covers
the three ways to shorten the first install. None of them has run on a real host.

#### Agent computer size

Agent computers default to 2 GiB RAM, 2 vCPUs and a sparse 100 GiB workspace; the installer asks, or set
`--agent-mem-mib` / `--agent-vcpus` / `--agent-workspace-gib`. Users resize each computer in its settings between
that default and the max.

| Option                    | `.env` key                  | Default                                                                                |
| ------------------------- | --------------------------- | -------------------------------------------------------------------------------------- |
| `--agent-mem-mib N`       | `FIRECRACKER_MEM_MIB`       | 2048 (at least 128)                                                                    |
| `--agent-max-mem-mib N`   | `FIRECRACKER_MAX_MEM_MIB`   | min(16384, (host RAM in MiB - 4800) / 2), never below the default memory               |
| `--agent-workspace-gib N` | `FIRECRACKER_WORKSPACE_GIB` | 100 (sparse: disk is used only as it fills); `FIRECRACKER_MAX_WORKSPACE_GIB` follows it up |
| `--agent-vcpus N`         | `FIRECRACKER_VCPUS`         | 2 (at most the host's cores and 32)                                                    |

- **When it asks.** For each value that no flag and no existing `.env` line gives, when a terminal is there. It
  reads the answer from `/dev/tty`, so `curl ... | sh` still asks; the default is in brackets and Enter takes it.
  It never asks with `--yes` (or `--non-interactive`), with `--no-kvm`, when `CI` is set, or when no terminal is
  attached: then it takes the defaults. It always prints the values it chose.
- **Checks.** Whole numbers only; the max memory may not be below the default memory. A default memory above the
  RAM-based max is a warning, not an error.
- **Upgrades.** A re-run keeps the values in `.env` unless a flag overrides one. An install from before these
  options (an `.env` without `FIRECRACKER_VCPUS` and this checkout's Compose project already has its Postgres volume)
  keeps the 8 vCPUs `deploy/services.yaml` used to set (at most the host's cores). A new install gets 2, also when its
  `.env` was written by `deploy/env-gen.sh` first. To change a value by
  hand, edit `FIRECRACKER_*` in `.env` and restart computer-runtime.
- Without the installer, Compose falls back to the same defaults (`deploy/services.yaml`), except for the max
  memory: that is a fixed 16384 MiB, not a value based on the host's RAM.

#### `--pull`: prebuilt images

By default the installer builds every image from the checkout. `--pull` uses the prebuilt Magnet images of
`ghcr.io/scd-24/magnet-*` instead.

- It needs `--image-tag TAG` (or `MAGNET_IMAGE_TAG` in the environment; the option wins). CI tags its images
  with the commit sha. An empty tag, `dev` and `latest` are refused, as in `deploy/update.sh`.
- The published tags are the release tags (`vX.Y.Z`) and `sha-<commit>` (every commit of `main`). The `sha-` form is
  checked against the checkout like a bare sha. CI publishes at most one release tag per git tag, takes the git tag
  name as one whole value (a name with a comma is refused), and fails rather than move a `vX.Y.Z` that already
  holds different images.
- A tag that is a full 40-character commit sha must be the commit of the checkout (Compose files and
  migrations have to match the images). This is skipped when the directory is not a git checkout, for
  example an unpacked release tarball: there the match is yours to check.
- The images are pulled during the preflight, before anything is written. If one cannot be pulled, the
  installer stops with nothing written and says to run `docker login ghcr.io` (a token that can read
  packages) or to build from source by leaving out `--pull`. **The images are private for now**, so expect to
  log in.
- In a domain install the web-app image is still built on the server: the domain is baked into it at build time (`VITE_*` build
  arguments). `--pull` pulls the other Magnet images and builds that one (`local` mode pulls it too: its URLs come from `.env` at start). The small helper images that no
  registry holds (`tls-init`, the SPIRE helpers) are built by `up` as before.
- The tag is written to `.env` as `MAGNET_IMAGE_TAG`, so `deploy/update.sh` sees the install as pinned. The
  images are not signed and not pinned by digest.
- What `--pull` does not change: sizes and times were not measured, and whether the pulled images work with
  the web image built here has not been tried.

#### `--create-user`: the first user without the SSH tunnel

Sign-up is off in an installed realm, so a new install has no user. `--create-user EMAIL` creates one in the
realm `magnet`, with the email as the user name and, with `--name`, a first and last name (split at the first
space).

```sh
deploy/install.sh --domain magnet.example.com --create-user you@example.com --name "Your Name"
deploy/install.sh --create-user you@example.com        # later, on a running install of this checkout
```

- It makes a random temporary password, prints it once, and Keycloak asks for a new password at the first
  login. Nothing stores it: if you lose the scrollback, delete the user in the admin console and run it again.
  Do not pipe the install output through `tee` or into a log file: the temporary password is in that output
  and would be written to disk.
- It runs `kcadm.sh` inside the `keycloak` container with the container's own admin login
  (`KC_BOOTSTRAP_ADMIN_*`). The admin password never leaves the container and is never printed. The user and
  the temporary password go in through stdin, not through a command line.
- With `--domain` it runs after `up` and waits up to `MAGNET_CREATE_USER_WAIT_S` seconds (default 300) for
  Keycloak. Alone, the default wait is 120 seconds. If it fails, the stack is still up: the message says what
  to run.
- A new Magnet account stays `pending` until an admin approves it, unless its verified email is in
  `MAGNET_ADMIN_EMAILS` ([Sign-in and approval](development.md#sign-in-and-approval)). With `--domain`, the
  installer therefore writes the address to `MAGNET_ADMIN_EMAILS` in `.env` before the first start, and the
  user is created with "Email verified" on. Alone, on an existing install, it does not touch `.env`: it prints
  a note when the address is not listed. This follows the migration and the sign-in docs; it has not been
  tried on a running stack.
- It refuses a user that already exists, and deletes a user whose password could not be set. The email must be
  a plain address; the name may not contain a double quote, a backslash or a control character.
- Tested with a fake `docker` and a fake `kcadm.sh` (`scripts/install-create-user.test.mjs`). It has not run
  against a real Keycloak 26.8.2: the `kcadm.sh` calls are the part that is unverified. The admin console
  through an SSH tunnel remains the fallback.

#### `deploy/get.sh`: from a release tarball

`deploy/get.sh` downloads a release tarball for a tag, checks its sha256 against a value you give it,
unpacks it and runs `deploy/install.sh` from it with the arguments after `--`. The repository and the images
are private for now, so it is documented here only in the form **download, inspect, then run**:

1. Download the script (or take it from a checkout) and read it. It is a short bash script.
2. Get the tarball hash from the release notes or from whoever made the release, not from the same place as
   the tarball.
3. Run it:

```sh
bash get.sh --tag TAG --sha256 HASH --file magnet-TAG.tar.gz -- --domain magnet.example.com --pull --image-tag TAG
```

- `--file` uses a tarball you downloaded yourself (for a private repository, with a tool that has your login).
  Without `--file` it downloads `https://github.com/SCD-24/magnet/archive/refs/tags/TAG.tar.gz` with curl and
  no login. Use `--url` for another place.
- Nothing is unpacked or run when the hash does not match. It also refuses an archive that has an absolute or
  `..` path, more than one top-level directory, a link pointing outside it, or no `deploy/install.sh`.
- The hash shows that the file is the one the hash belongs to. It does not show that the release is good.
- An unpacked tarball is not a git checkout, and `deploy/update.sh` needs one.

## Upgrading

### Existing Keycloak (Compose and Helm)

`docker compose up` runs the one-shot `keycloak-realm-security` service. The Helm chart runs a
post-install/post-upgrade hook Job (`realmSecurity.enabled`). Both run the script below through
`infra/keycloak-upgrade/apply-realm-security-retry.sh`, which retries while Keycloak starts and passes
exit 2, 3 and 4 through. No manual step is needed.

If the realm is stricter or unreadable, that service/Job fails (exit 3/4) and changes nothing.

The manual commands remain for `--force`. Keycloak keeps its realm in Postgres and `--import-realm` skips
a realm that already exists. The brute-force lockout and password policy in
`infra/keycloak/magnet-realm.json` therefore apply to fresh installs only. Apply them once to an existing
deployment:

```sh
docker compose exec -T keycloak sh -s < infra/keycloak-upgrade/apply-realm-security.sh
```

For Helm:

```sh
kubectl -n <ns> exec -i <keycloak-pod> -- env KC_URL=http://localhost:8080/auth sh -s < infra/keycloak-upgrade/apply-realm-security.sh
```

How the script behaves:

- It is idempotent and prints the resulting values.
- It never weakens a stricter realm. If the realm already has a stricter lockout or password policy, it
  changes nothing and exits 3.
- To apply the values anyway, re-run with `--force` (after `sh -s`, e.g. `sh -s -- --force`) or
  `KC_ALLOW_WEAKER=1` (`true` also works; any other value does not force).
- If it cannot read the realm's current values, it changes nothing and exits 4.
- It also hardens the `master` realm (#933; it holds the admin accounts) with the same values. It reads
  both realms before changing either. `KC_REALMS` (names of `[A-Za-z0-9._-]` only) overrides the list and
  makes `KC_REALM` ignored. A stricter or unreadable `master` realm stops the run with nothing changed.
- Confirm with `GET /admin/realms/magnet` and `GET /admin/realms/master` (`bruteForceProtected: true`).
- The password policy only affects passwords set after that. Existing short passwords stay valid until
  changed.

### NULL-action fail-closed grants (#832)

After the migrations (`docker compose run --rm migrate`) and before policy-guard serves traffic, run
`infra/policy-upgrade/check-null-grant-actions.sql` as the Postgres admin role:

```sh
docker compose exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet' < infra/policy-upgrade/check-null-grant-actions.sql
```

It must exit 0. Otherwise every action of the tools it lists is blocked with `action_not_granted`. See
[services/policy-guard/README.md](../services/policy-guard/README.md#grants-without-an-action-list).

### Before a release that changes `FIRST_PARTY_ACTION_RENAMES`

Before a release that changes `FIRST_PARTY_ACTION_RENAMES` or removes a seed action, also run
`db/checks/stored-first-party-actions.sql` and `db/checks/stored-tool-actions.sql`. The first one:

```sh
docker compose exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet' < db/checks/stored-first-party-actions.sql
```

Both are read-only and must return no rows. See `db/checks/README.md` (#841, #861).
