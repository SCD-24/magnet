# Bundled reverse proxy (#1020, S3)

Caddy in front of the single-server Compose install. It terminates TLS (automatic certificates) and
publishes an allow-list of routes. Nothing else of the stack is reachable from outside.

Not run on Docker yet: `scripts/proxy.test.mjs` runs the Caddyfile with a real Caddy against fake
upstreams. See "Not verified" below.

## Names and routes

Four DNS names, all pointing at the server. `MAGNET_DOMAIN` is the first one.

| Name              | Path                                                                   | Upstream               |
| ----------------- | ---------------------------------------------------------------------- | ---------------------- |
| `<domain>`        | everything (SPA, `/oauth/callback`)                                    | `web-app:5173`         |
| `api.<domain>`    | `/v1/*`, `/healthz` (WebSocket on `/v1/stream`, `/v1/computer/stream`) | `platform-api:4000`    |
| `events.<domain>` | `/v1/messages`, `/healthz`                                             | `event-ingestion:4010` |
| `auth.<domain>`   | `/realms/magnet`, `/realms/magnet/*`, `/resources/*`                   | `keycloak:8080`        |

Everything else is 404 from the proxy. Never routed: Keycloak `/admin`, `/realms/master` and the welcome
page, Keycloak management, Temporal, Vault, Postgres, MinIO, channel-gateway, oauth-broker, and every other
service port. Reach the Keycloak admin console through an SSH tunnel to `127.0.0.1:8080` (`KC_HOSTNAME_ADMIN`).

Keycloak is on its own host at the root path (decision D1 on #1020). Helm serves it at `<host>/auth`; the
allow-list is the same two prefixes. Keep the two apart in `OIDC_ISSUER`:

|            | issuer                                |
| ---------- | ------------------------------------- |
| Helm       | `https://<host>/auth/realms/magnet`   |
| this proxy | `https://auth.<domain>/realms/magnet` |

## Install with `deploy/install.sh` (S4)

```sh
deploy/install.sh --domain magnet.example.com            # preflight, render, verify, start
deploy/install.sh --render-only --domain magnet.example.com   # write .env and the realm, start nothing
deploy/install.sh --verify [--domain magnet.example.com]      # check the files of an existing install
deploy/acceptance.sh --domain magnet.example.com         # from ANOTHER host, after the start
```

Options: `--no-kvm` (fake VM driver, no agent computers), `--public-ip IP` (NAT or cloud host),
`--skip-dns-check`, `--pull --image-tag TAG` (prebuilt images instead of a source build) and
`--create-user EMAIL [--name NAME]` (the first user, no SSH tunnel); the last two are described in
[docs/self-hosting.md](../../docs/self-hosting.md#install-options). The script stops at the first failure, in this order:

1. `--domain` must be a plain lowercase DNS name (no scheme, port, path, wildcard, trailing dot, IP). It is
   written into `.env`, the Caddyfile environment and image build arguments.
2. Preflight: supported system (see "Supported systems" below), Docker, Compose v2, `/dev/kvm`, disk, memory, ports 80 and 443 free, no earlier Magnet volumes,
   all four names resolve to this host (a failed certificate request is retried and hits Let's Encrypt rate
   limits).
3. `.env` (mode 600, never overwritten) with every secret generated. Everything that depends on the domain is
   written by one function (`render_env`), see the table below.
4. The Keycloak realm is rendered to `deploy/rendered/realm/` (git-ignored): `registrationAllowed: false`,
   redirect URI exactly `https://<domain>/callback` (the SPA's OIDC callback), post-logout URI and web origin
   exactly `https://<domain>`. No wildcard. `infra/keycloak/magnet-realm.json` is not edited. Keycloak imports
   a realm once, so this happens before the first `up`.
5. `verify_install` checks `.env` and the rendered realm. The overlay has a second, independent gate: the
   one-shot `proxy-guard` service re-checks the realm file the proxy's Keycloak will import, and the proxy
   `depends_on` it, so the proxy does not start with sign-up open, a wildcard redirect or another post-logout
   URI. Keycloak `depends_on` it too, so a bad realm file is never imported (the import happens only once).
   A second one-shot, `signup-guard`, checks the **live** realms (`magnet` and `master`) through Keycloak's admin
   API and the proxy `depends_on` it too: a database restored from an older backup keeps its old sign-up setting
   (the file is not read again), and `proxy-guard` cannot see that. Exit 5 means sign-up is open, 4 that it could not be
   read. See "After a restore" in `deploy/backup/README.md`. It runs the same script as `keycloak-realm-security`
   with `--check-signup-only --check-redirects` and changes nothing: the second flag compares the `magnet-web` client of
   the live `magnet` realm with `https://<domain>/callback` (redirect URI), `https://<domain>` (web origin) and
   `https://<domain>` (post-logout URI), exit 5 on any difference. The same flag also exits 5 when that realm has a client other
   than Keycloak's built-ins and `magnet-web` (ids you added yourself go in `MAGNET_ALLOW_CLIENTS` in `.env`, space-separated)
   or an identity provider with `trustEmail` on (#1020, G2 and G3).
6. `docker compose ... up -d --build`.

The installer is for a new server. It refuses a host that has Magnet volumes, and refuses to run when `.env`
exists. The proxy-guard checks the file, not a realm that is already in Keycloak's database; `signup-guard` checks
the database for sign-up and for the redirect settings of the `magnet-web` client, and the proxy stays down until they are
right (admin console through the SSH tunnel). It does not look at users.

### Supported systems

`deploy/install.sh` is meant for one kind of server (decision 4 of #1020): **Debian 12 or 13, or Ubuntu 22.04
or 24.04, on x86-64, with KVM** (`--no-kvm` runs without agent computers). Nothing else is supported in this
first version: not another Linux, not macOS or Windows, not Arm (`aarch64`), not a Debian or Ubuntu release
that is not in the list.

- The preflight reads `ID` and `VERSION_ID` from `/etc/os-release` as plain text and `uname -m`. A system
  outside the list, an unreadable `/etc/os-release` and a machine that is not `x86_64` all stop the install
  before Docker is looked at, with a message that names what was found. Nothing is written.
- `--render-only`, `--verify` and `--render-realm` only read and write files, so they do not check the system.
- The list is `SUPPORTED_OS` at the top of `deploy/install.sh`. The releases are the ones that the research
  agent proposed for decision 4; **the install has run end to end on one real host; which release and hardware were not recorded, so no listed release is confirmed yet** (see "Not verified").
  Add a release only after the install, update and rollback have run on it.
- Docker Engine with the Compose v2 plugin, `age` 1.3.0 or newer (for backups; the package in some distributions is older, so `apt install age` may not be enough, see "Back up" in `deploy/backup/README.md`), `getent`, `ss` and
  `/dev/kvm` are installed by the operator; the script does not install them.
- Minimum memory, CPU and disk are not measured yet. The script's disk (40 GiB) and memory (about 7000 MiB)
  checks are guesses.

### Changing the domain later

A new domain changes the issuer, so every token and session breaks, and the web image must be rebuilt
(`VITE_*` are build arguments). `deploy/install.sh --verify --domain <new>` therefore fails on an install made
for another domain. Treat a new domain as a new install: back up, remove the stack and its volumes, and run
the installer on the clean host. There is no in-place re-render.

### What `.env` derives from the domain

```sh
MAGNET_DOMAIN=magnet.example.com
KC_HOSTNAME=https://auth.magnet.example.com
KC_HOSTNAME_ADMIN=http://localhost:8080
OIDC_ISSUER=https://auth.magnet.example.com/realms/magnet
OIDC_DISCOVERY_URL=https://auth.magnet.example.com/realms/magnet
OIDC_JWKS_URL=https://auth.magnet.example.com/realms/magnet/protocol/openid-connect/certs
VITE_OIDC_ISSUER=https://auth.magnet.example.com/realms/magnet
VITE_PLATFORM_API_URL=https://api.magnet.example.com
VITE_PLATFORM_WS_URL=wss://api.magnet.example.com
VITE_EVENT_INGESTION_URL=https://events.magnet.example.com
WEB_ORIGIN=https://magnet.example.com
OAUTH_REDIRECT_URI=https://magnet.example.com/oauth/callback
```

Internal OIDC URLs (S4 item 5): with `MAGNET_NODE_ENV=production`, platform-api, event-ingestion and
policy-guard refuse `http://` OIDC URLs (#905). The installer uses the public issuer for discovery and keys,
and `OIDC_ALLOW_INSECURE_HTTP` stays empty. Inside the Compose network the name `auth.<domain>` is an alias of
the proxy container (`deploy/compose/proxy.yml`), so the backends reach Keycloak through the proxy and its
allow-list, with the public certificate, and no hairpin through the public address. A backend that starts
before the certificate exists fails its first discovery request and retries (`restart: unless-stopped`).

The admin console stays off the internet (`KC_HOSTNAME_ADMIN=http://localhost:8080`). Reach it with
`ssh -L 8080:127.0.0.1:8080 <server>` and `http://localhost:8080`.

### Sign in to the admin console: one-time step (#933)

You do not need this if you created your first user with `--create-user`. Do this once, only if you want to use the admin console: after the installer has finished and Keycloak is running, before you first open it.

Why: the admin console signs in through the public address of the `master` realm. Here that is `https://auth.<domain>`, and the proxy does not route `/realms/master` there (see the table above). This step makes the `master` realm use `http://localhost:8080` instead. The Helm chart README describes the same step ("Keycloak admin console URL").

1. On the server, in the install directory, run the command below.
2. When it asks for a password, type the password of your admin user. On a new install that is `KEYCLOAK_ADMIN_PASSWORD` from `.env`. The command asks for it, so the password is not in the command line or in `ps`.

```sh
docker compose --env-file .env --env-file deploy/compose/production.env \
  -f docker-compose.yml -f deploy/compose/proxy.yml exec -it keycloak sh -c \
  '/opt/keycloak/bin/kcadm.sh config credentials --server http://localhost:8080 --realm master --user "$KC_BOOTSTRAP_ADMIN_USERNAME" \
  && /opt/keycloak/bin/kcadm.sh update realms/master -s attributes.frontendUrl=http://localhost:8080'
```

The command signs in as `KC_BOOTSTRAP_ADMIN_USERNAME` inside the container, which is `KEYCLOAK_ADMIN_USER` from `.env`. If you renamed that user or made another admin, put that user name in place of `"$KC_BOOTSTRAP_ADMIN_USERNAME"`.

`localhost:8080` in this command is inside the Keycloak container. Do not change it to your own address or to the SSH tunnel port.

The command prints nothing when it works. To check, open an SSH tunnel (`ssh -L 8080:127.0.0.1:8080 <server>`), open `http://localhost:8080` in your browser and sign in. If you are sent to `https://auth.<domain>` instead, the setting was not saved. Read it with `kcadm.sh get realms/master --fields attributes`.

To undo, run the same command with `-s attributes.frontendUrl=` (empty). Do this before you unset `KC_HOSTNAME_ADMIN`.

Not verified: this has not been run against a live Keycloak 26.8.2, and the installer (`deploy/install.sh`) does not run it for you.

## Set by hand instead (no installer)

Set the same names as above in `.env`, put a realm with sign-up off and the exact URIs in a directory, and
point `MAGNET_REALM_DIR` at it. The overlay needs `MAGNET_REALM_DIR` and `MAGNET_DOMAIN`. Start the stack
with the overlay:

```sh
docker compose --env-file .env --env-file deploy/compose/production.env \
  -f docker-compose.yml -f deploy/compose/proxy.yml up -d --build
```

The `VITE_*` values are build arguments: the web-app image has to be built with them (runtime configuration
is open decision 1 of #1020). Ports 80 and 443 must be reachable from the internet for the certificates.

## The Vault unseal key

Vault stores the users' provider API keys and OAuth tokens. It starts sealed and cannot be read until it is unsealed.
Decision 2 of #1020 for this install: it unseals itself from a file on the same server. Nothing is typed by hand.

- **Where.** `vault-init` runs `vault operator init` with one key share and a threshold of one, and writes the key as
  `unseal-key` on the Docker volume `vault-init-data` (mounted at `/vault/init`). The file is owned by the non-root
  `vault` user with mode 0400, and the directory has mode 0711. The `vault` container mounts the volume read-only.
- **How it is used.** `infra/vault/entrypoint.sh` checks `vault status` every 2 seconds. When Vault is sealed and the
  file is readable it runs `vault write sys/unseal key=@/vault/init/unseal-key`, so Vault is open again after every
  restart or reboot. `vault-init` makes the same call on every `up`. The key is read from the file: it is never a
  command-line argument, so it is not in the process list.
- **The root token is not kept.** `vault-init` makes a short-lived root token from the unseal key for its own run and
  revokes it when it exits. No root token is on disk after the install.
- **What it protects against, and what it does not.** The file keeps Vault's data on disk unreadable without it, and a
  copy of `vault-data` alone is useless. It does **not** protect against anyone who is root on the server or who can
  run Docker (the `docker` group is root): they can read the volume, or make a root token with
  `vault operator generate-root`. Whoever has the key and a copy of `vault-data` can read every stored provider key.
  Keep both off any machine you do not trust.
- **Backups contain it.** `deploy/backup/backup.sh` backs up `vault-init-data` together with `vault-data`, always
  encrypted to your age key (see `deploy/backup/README.md`). Both volumes are needed: without the key a Vault cannot
  be opened, and without `vault-data` the key opens nothing. The key never changes (this version has no rekey), so
  the key in any backup made since the install opens the current `vault-data`: a leaked old backup is as bad as a new
  one. A key from a different install opens nothing.
- **Losing it.** If the file is gone and Vault is already initialised, `vault-init` stops with
  "vault-init: Vault is initialised but /vault/init/unseal-key is missing." and three more lines: "do NOT run
  'docker compose down -v' on a server with data: it deletes the database too", "restore the vault-init-data volume
  from a backup" (this section) and "on a throw-away development stack only, 'docker compose down -v' resets
  everything", and the services that wait for it stay down. `down -v` deletes every volume, including Postgres.
  Do this instead:
  1. Restore `vault-init-data` from a backup with `deploy/backup/restore.sh`. It restores the whole backup, not one
     volume: it refuses volumes that are not empty, and with `--force` it replaces all of them, the database too, with
     the state of the backup (see `deploy/backup/README.md`). Any backup made since the install holds the right key.
  2. With no backup, the stored provider keys cannot be recovered and the only way out is a new Vault, which means
     every user enters their provider keys again. Take the stack down with `docker compose down` (**without `-v`**; Docker will not
     remove a volume while any container, even a stopped one, uses it), run
     `docker volume rm <project>_vault-data <project>_vault-init-data` (`<project>` is the Compose project name, the
     checkout directory name unless `COMPOSE_PROJECT_NAME` is set), then `docker compose up -d` with the installer's
     flags. **Untested:** not run on a real install.
- **Check that it is there** without printing it: `docker compose run --rm --no-deps --entrypoint ls vault-init -l /vault/init`
  lists `unseal-key` and no `root-token` (use the installer's `--env-file` and `-f` flags, as in the smoke check of `docs/release-notes.md`).
- **Not offered in this version.** Unsealing by hand at each start, a key held by a key service (KMS, HSM), several
  key shares, and rotating the key (`rekey` is closed on purpose, see `infra/vault/config.hcl`). There is no tested
  procedure for any of them. The Helm chart does not use this file.

Not verified: the real file owner and mode on a running install, the restart behaviour with a real Vault, and the
loss and restore case above were read from `infra/vault/init.sh`, `infra/vault/entrypoint.sh` and
`docker-compose.yml`, not run.

## Stack health (`deploy/status.sh`)

```sh
deploy/status.sh [--wait SECONDS]     # on the server; exit 0 healthy, 1 not healthy, 2 cannot tell
```

Reads `docker compose ps -a` with the installer's flags and judges every service of `docker compose config --services`
(opt-in profiles count only when `COMPOSE_PROFILES` enables them). A long-running service must be `running`, and
`healthy` when it has a healthcheck. A one-shot (`restart: 'no'`: `migrate`, `vault-init`, `proxy-guard`,
`signup-guard` and the other init services) must have `exited` with code 0. A service with no container fails. It prints
one line per container with `OK` or `FAIL`, never a log line or a value from `.env`. `--wait SECONDS` keeps checking
until the stack is healthy (for the minutes after an install or update, while healthchecks are `starting`).
`seed-agent` (profile `tools`) is the one exception: it is run by hand with `docker compose run --rm`, so no container is
its normal state and it shows `OK` ("no container"); a container of it that exists must have exited 0 like any one-shot.
A `FAIL` on `proxy` while `signup-guard` failed means the proxy was held back (see "After a restore").
It checks Compose's view from the server, not the public names: use `deploy/acceptance.sh` for that. The list of
one-shots is in the script; `scripts/status.test.mjs` fails when it drifts from the Compose files.

## External acceptance (`deploy/acceptance.sh`)

Run from another host. It checks: 200 for the web root, `/oauth/callback`, `/callback`, `api` `/healthz`, a
WebSocket upgrade on `/v1/stream`, `events` `/v1/messages`, and the discovery document (its `issuer` must equal
`https://auth.<domain>/realms/magnet`); 400 or 404 for `auth.<domain>/`, `/admin`, `/realms/master`,
`/realms/MASTER/` and the encoded-slash and dot-segment variants; that Keycloak refuses the registration page with 400;
that a redirect URI of `https://<domain>.evil.example/`, `https://<domain>/x` or with a wildcard is refused and
the exact one is accepted; that the internal ports (5432, 7233, 8080, 8200, 8210, 8233, 8443, 9000, 9001,
4000-4240) are closed. Not checked, do by hand: that a forged `X-Forwarded-For` is ignored in the Keycloak
login event, and that the login page renders its CSS (a `/resources/` asset path needs a browser).

## Rules the Caddyfile enforces

- **D2, encoded slashes.** On `auth.<domain>`, a raw path with `%2e`, `%2f`, `%5c`, `%25`, `%00`, `;`, a
  backslash, an empty segment or a `.` / `..` segment gets 400 before any route. Caddy matches the decoded,
  cleaned path but forwards the original URI, so without this `/realms/magnet%2F..%2Fmaster/` could match
  the magnet-realm rule. The query string is not checked (`redirect_uri=https%3A%2F%2F...`).
- **Case.** Realm paths are matched case-sensitively. `/realms/MASTER/` and `/realms/Magnet/` get 404.
- **D3, forwarded headers.** `X-Forwarded-For`, `-Proto` and `-Host` are set from the real connection on
  every upstream. `Forwarded`, `X-Real-IP`, `X-Forwarded-Port`, `-Prefix` and `-Server` are dropped. There is
  no `trusted_proxies`: never add one. Keycloak runs with `KC_PROXY_HEADERS=xforwarded`, so lockout and
  `sslRequired` see the real client. Keycloak's loopback port 8080 accepts those headers from any local
  process, so on a shared host anyone with a shell can forge a client address. That is acceptable on a
  single-tenant server; do not publish 8080.
- **D6, default deny.** Only the four site blocks exist; there is no catch-all that proxies. An unknown
  `Host` reaches no upstream. The admin endpoint of Caddy is off.

## Tests

```sh
node --test scripts/proxy.test.mjs          # CADDY_BIN=/path/to/caddy if it is not on the PATH
node --test scripts/install.test.mjs        # the installer, the guard and acceptance.sh (the acceptance.sh tests through the proxy need Caddy)
```

The static checks always run. The routing tests need Caddy and are skipped with a warning without it. CI installs
Caddy and fails if any of these tests is skipped.

## Not verified

- `deploy/install.sh`, `deploy/acceptance.sh` and `deploy/proxy/proxy-guard.sh` are tested for their file
  output and logic only (`scripts/install.test.mjs`). The preflight (Docker, KVM, disk, memory, ports, DNS)
  and the real `up` have run end to end on one real host, as the user reported; the release and hardware of
  that host were not recorded. The automated tests still use only a fake `os-release` and a fake `uname`, so
  no listed Debian or Ubuntu release is confirmed to work. The disk and memory minimums are guesses, not measured.
- Whether platform-api, event-ingestion and policy-guard start when `https://auth.<domain>` is not yet
  reachable (first boot, before the certificate), and whether Node and the Rust services accept the Let's
  Encrypt chain, are not checked. The network alias is the answer to #905 on paper only.
- `deploy/acceptance.sh` ran against a real Caddy and fake upstreams, not against Keycloak. That
  Keycloak answers 400 to the registration page when sign-up is closed comes from reading its 26.8.2 source; what
  it answers to a bad `redirect_uri` is assumed (a 400 or an error page).
- No `docker compose` run: the overlay, the service names and ports, `depends_on`, and that Keycloak accepts
  `KC_PROXY_HEADERS=xforwarded` together with `--hostname-backchannel-dynamic=true` were read, not run.
- No TLS, ACME or HTTP-to-HTTPS redirect (the tests use plain `http://` site blocks).
- No Keycloak: how it handles `%2F` or `..` in a realm path is unknown, and the guard does not depend on it.
  Which prefixes its login and account pages load assets from (only `/resources/` is assumed) is not checked
  in a browser. Keycloak's own forged-`X-Forwarded-For` behaviour (event log, lockout) is not checked.
- The bundled Caddy version is `caddy:2.11.9-alpine`. The tests ran on `caddy-bin` 2.11.9 from PyPI, the
  same upstream release, not on the Docker image.
- Whether Caddy publishing 80 and 443 conflicts with anything on a customer's host.
