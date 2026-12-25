# Post-quantum cryptography status

This page says what Magnet's connections and signatures use today, and what is not covered. It is an inventory. It is not a claim that Magnet is protected against quantum computers. Read [What we do not claim](#what-we-do-not-claim) before you quote anything from it.

- **Written against:** `origin/main` `2ea08564a73533ae928241845fca3370181508a6`. The inventory was first read at `33f6909b`. The 9 files that changed between the two are contribution documents, the PR template and two infra tests, not the code listed here. Rows changed since then were changed in these commits (the rows do not name them): N1 and N3 at `f628d8f4` (#1393), I10 at `0de9b28d` (#1395), R1 to R4, I4 and the Rust pins at `58f9e47a` (#1397). The Verified cells of R2 and R3 and the text about them were changed by PQC-3b part C (Refs #1391), the change that adds this sentence. The Postgres text (the Postgres bullet, R5, I5, the probe limits and the live-checks line) was rewritten by PQC-5g, a docs-only change, against `b18c61dc`, after PQC-5b, PQC-5c and PQC-5d had merged. None of the commit shas in this paragraph, nor `cc832eb0` below, is in the history of the current `main`, so you cannot check them out from it. The whole page has not been reviewed again since. On 2026-12-25 only the accepted token algorithms (R8, N4 and the "Every signature" bullet) were re-read, against `main` at `6694650e`.
- **Source of the inventory:** the PQC plan of 3 Dec 2026 (not stored in the repo), package PQC-1.
- **Live checks:** R2 (2026-12-04, run by an agent at the owner's direction, with the probe), R3 (2026-12-04, VM-to-proxy leg only, run by an agent in its own VM), and R5 and I5 (2026-12-04, 18:05Z to 18:36Z, run by an agent session at the owner's direction on the owner's Compose install at `b18c61dc`, with an `openssl` client, SQL queries and `psql` logins, not the probe; the owner reported the results). All other cells are empty. A cell is filled only when output from a running install is pasted into it or quoted word for word below it, with who ran it and with what. The R2 cell holds probe output. The R3 output and the Postgres output came from other tools, not the probe, and are marked as such under [R3 output](#r3-output) and [Postgres output](#postgres-output).

## Not covered

Today the following are **not** protected by a hybrid key exchange, or are not encrypted at all.

- **Rust services.** The code builds all TLS in the five Rust services on rustls with the aws-lc-rs provider and lists X25519MLKEM768 first, then X25519, secp256r1 and secp384r1. This includes the egress proxy's connections to the internet (R1) and all internal mTLS (R2 to R4). On 2026-12-04 an agent ran the [probe](#running-the-probe) at the owner's direction against a live install (the owner's Compose install, stack at cc832eb0; the image revision labels read `unknown`, so the code is stated by the owner's host, not by label): the four host-side R2 listeners negotiated X25519MLKEM768 with a Node client (see the R2 row). R1 and R4 were not observed live; treat them as classical. R3 was observed on one VM-to-proxy connection only (see the R3 row), which says nothing about the proxy's outbound leg (R1). Database connections from the Rust services are covered by R5 only: sqlx is built with TLS on aws-lc-rs and offers X25519MLKEM768 first whenever a connection uses TLS, but whether one does depends on the `sslmode` of each `DATABASE_URL`: the Compose URLs set it (default `verify-full`), other installs set their own (see R5, and the Postgres bullet below for what was and was not observed), and MAGNET_TLS_KX does not apply to them. A peer that does not support the hybrid group, and a guest running an older VM image, still negotiate X25519. Setting `MAGNET_TLS_KX=classical` on a service removes the hybrid group from its list without a rebuild (empty or unset keeps it; any other value stops the service at start). The vm-daemon in the guest reads no such setting from the host stack today and keeps the default, but a classical host makes every host-to-guest connection classical. Certificates and signatures stay classical.
- **Postgres.** On Compose, the code starts the bundled Postgres with `ssl=on` and the groups `?X25519MLKEM768:X25519:prime256v1` (I5), and every Compose `DATABASE_URL` carries `sslmode=${MAGNET_DB_SSLMODE:-verify-full}` (R5). `MAGNET_PG_SSL=off` and `MAGNET_DB_SSLMODE=disable` revert them. sqlx is built with TLS on aws-lc-rs and offers X25519MLKEM768 first on every connection that uses TLS. On 2026-12-04 an agent session, at the owner's direction, ran checks on the owner's Compose install at `b18c61dc` and the owner reported the results (see [Postgres output](#postgres-output)): an `openssl` client offering `X25519MLKEM768:X25519` negotiated X25519MLKEM768 with the server, and an X25519-only client got X25519. Roles `magnet_*` and `keycloak` were connected over TLSv1.3; `temporal` and the `postgres` superuser role were not encrypted. For about one minute the server was set to accept only `X25519MLKEM768`; the `magnet_*` roles connected at that moment, including the two roles of the services built on sqlx (`magnet_policy_guard`, `magnet_computer_runtime`), were on TLS (Check 5). Check 5 did not read the group of any single connection, and the client in Check 3 was `openssl`, not sqlx. `temporal` connects to Postgres without TLS. Refusing plaintext logins (`pg_hba.conf`, PQC-5d) is off by default (`MAGNET_PG_HBA_FILE` unset). It was turned on for that install at 18:32Z and one plaintext login as `magnet_policy_guard` was refused (Check 6); it stays on there. Where it is on, it still lets `temporal` and `keycloak` log in without TLS. Outside the bundled Compose Postgres nothing was observed. The Helm chart and `infra/tofu` write no `DATABASE_URL` with an `sslmode`. Under sqlx's default `sslmode=prefer` (a URL with no `sslmode`), sqlx switches to TLS whenever the server offers it, and in that mode it does not check the server certificate. That likely covers managed Postgres (RDS, Cloud SQL) and CloudNativePG installs whose URLs set no `sslmode`; it is unverified, as is what the Node `pg` clients do there, because the URL comes from a secret outside the repo. `MAGNET_TLS_KX` does not apply to these connections.
- **Temporal worker connection from Node (N2).** It uses the Temporal SDK's Rust core with `ring`. We cannot change it.
- **Keycloak's own listener (I3).** The image runs OpenJDK 21. The connection from the reverse proxy to Keycloak is not hybrid.
- **The bundled object store (I12).** Plain HTTP inside the Compose network.
- **Backups (I10).** New backups default to post-quantum `age` recipients. Every backup made before that change, and every backup made with `--allow-legacy-recipient`, is encrypted to a classical `age1...`, `ssh-ed25519` or `ssh-rsa` recipient and stays readable later by whoever holds a copy. Nothing re-encrypts or deletes them; the operator decides (`deploy/backup/README.md`, "Backups made before this change").
- **Every signature.** Certificates (SPIRE, the dev CA, Let's Encrypt), exec and action tokens (Ed25519), Keycloak tokens (RS256, RS384, ES256 or ES384 accepted) and licence leases (EdDSA) all use classical algorithms. A hybrid key exchange does not change that.
- **Any peer that lacks the hybrid group.** The connection falls back to a classical key exchange.
- **SSH used by operators (I11).** Depends on the operator's own OpenSSH version. Not checked.

## What we do not claim

Until each item above is done **and** shown on a live install with the probe or the named test, no README, website, UI text, sales answer, pull request or issue may say that Magnet is safe against quantum computers, in any wording. That covers the phrases "quantum" with "safe", "proof" or "resistant", and "post-quantum" with "secure". It also covers saying that Magnet complies with FIPS 203, 204 or 205, CNSA 2.0, or CISA or NIST guidance.

- **No "Magnet uses post-quantum cryptography".** At best, a hybrid key exchange is offered on connections where both ends support it. Authentication stays classical everywhere.
- **No "FIPS 203 compliant" or "FIPS validated".** ML-KEM-768 inside X25519MLKEM768, through aws-lc-rs or OpenSSL, is not a validated module and is not a compliance statement.
- **No "all traffic".** Temporal's own Postgres connection, Postgres on installs that are not the bundled Compose one (unverified), Rust-to-Postgres group negotiation outside the one Check 5 window (no per-connection group was read), the Temporal worker connection, Keycloak behind the proxy, the bundled object store and any peer without the group are outside.
- **No "backups are protected against future decryption"** for a backup made before the planned backup change, or made with the legacy flag.
- **No "tested"** for anything an agent sandbox could not run, until the owner has run it.
- **What may be said, only after the Rust and Node TLS work is verified live:** "Magnet's own services prefer the hybrid key exchange X25519MLKEM768 and fall back to classical key exchange with peers that do not support it. Certificates and tokens still use classical signatures." That sentence is **not true today**.

## How to read the tables

Class:

- **KEX**: key exchange or public-key encryption. Recorded traffic or files can be decrypted later, so these come first.
- **SIG**: signatures. They cannot be forged after the fact, so these come later.
- **SYM**: symmetric cryptography only. Listed so nobody plans work on it.
- **none**: no cryptography on this path.

Basis (how sure we are):

- **repo**: read in this repository (file or `Cargo.lock`, `Cargo.toml`, a grep with 0 hits).
- **external**: taken from a web page or a project's source. Not read again for this page.
- **unconfirmed**: inferred, or the page could not be read.

"Planned" names a work package of the PQC plan. A planned change is not a done change.

## Rust services

Pins in `Cargo.toml`: rustls `aws_lc_rs`, tokio-rustls `aws_lc_rs`, tonic `tls-aws-lc`, reqwest `rustls-no-provider`, rcgen `ring` (certificate generation) and policy-guard's direct `ring` dependency (R9), sqlx with `tls-rustls-aws-lc-rs` and rustls with `prefer-post-quantum` (R5; re-read at `b18c61dc`), jsonwebtoken `rust_crypto`. `Cargo.lock`: rustls 0.23.46, tokio-rustls 0.26.6, tonic 0.14.9, reqwest 0.13.5, rcgen 0.14.10, aws-lc-rs 1.19.0, aws-lc-sys 0.47.0, ring 0.17.14, rustls-webpki 0.103.17, sqlx 0.9.0. `aws-lc-rs` and `aws-lc-sys` are in `Cargo.lock` next to `ring`, which stays for rcgen, policy-guard and the webpki and x509 crates (repo, read in `Cargo.toml` and `Cargo.lock` at `58f9e47a`, the merge of #1397; the commit in "Written against" above predates this paragraph).

| # | Where | What | Class | Basis | State today | Verified on a live install |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| R1 | `crates/service-kit/src/http_client.rs` | Every outbound HTTPS call from Rust: egress proxy to the internet, oauth-broker token endpoints and Vault, policy-guard JWKS, computer-runtime object store. Built with the aws-lc-rs provider from `service_kit::tls_provider`. | KEX | repo | Code offers X25519MLKEM768 first, then X25519, secp256r1, secp384r1; a server without the hybrid group gets X25519. Switch: `MAGNET_TLS_KX=classical` (empty keeps the hybrid group). In-memory handshake tests only; **not verified on a live install**. | |
| R2 | `crates/service-kit/src/mtls_stream.rs`, `mtls.rs` | Internal mTLS. tonic servers in `services/{computer-runtime,policy-guard,oauth-broker,egress-proxy,vm-daemon}/src/main.rs`; tonic clients and raw rustls in the same crates. Provider, tonic feature (`tls-aws-lc`) and `install_default()` in each `main`. | KEX | repo | X25519MLKEM768 offered first by both ends. A Node client offering the hybrid group first got X25519MLKEM768 from the four host-side listeners (policy-guard, egress-proxy, oauth-broker, computer-runtime) on a live install (see the Verified cell); the vm-daemon listener (R4) was not probed. Rust-to-Rust connections use the same list but were not observed directly. A mixed-version pair falls back to X25519. | `policy-guard:4201 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`egress-proxy:4211 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`oauth-broker:4221 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`computer-runtime:4241 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`exit=0`<br>— 2026-12-04 14:42Z, the owner's Compose install at cc832eb0 (PR #1398, includes PQC-3), run by an agent at the owner's direction. The image revision labels read `unknown`, so the running code is stated by the owner's host (cc832eb0), not by label. Run in an agent session, tag dev. Probe container: Node v24.23.0, OpenSSL 3.5.9 (image `node:24-bookworm-slim`, digest sha256:f3690d9d…, as reported by the owner). |
| R3 | `services/egress-proxy/src/vm/ca.rs` | TLS the egress proxy terminates for agent VMs (the VM CA). | KEX | repo | Code offers the same group list as R1 to the VMs. A guest client decides the group from its own list. Observed live on one VM-to-proxy connection only (see the Verified cell); otherwise in-memory handshake tests only. | Run by an agent in its own agent VM on the owner's Compose install (tag dev, `cc832eb0`), 2026-12-04 14:46:47Z. Install placement confirmed by the owner from that install's database (VM recorded running there at 14:46:22Z, rechecked 15:24Z). The VM's process was restarted at 14:58Z, after this test; the owner did not inspect inside the VM. The image revision labels read `unknown`, so the running code is stated by the owner's host (`cc832eb0`), not by label. Output below, under [R3 output](#r3-output). Covers the VM→egress-proxy leg only (the proxy terminated the connection, issuer `CN=Magnet agent VM CA`). The proxy's outbound leg (R1) and the in-VM daemon (R4) are not covered. |
| R4 | `services/vm-daemon` | Guest side of the desktop gRPC, over vsock or TCP. Built into the agent-VM image. | KEX | repo | Code offers the same group list. Reaches a guest only with a rebuilt VM image (`pnpm vm:image`) and recreated VMs; until then host and guest use X25519. The guest keeps the default group list. **Not built into an image or verified on a live install.** | |
| R5 | sqlx, every Rust service with `DATABASE_URL`; `deploy/services.yaml`, `docker-compose.yml`, `.env.example` | Postgres. sqlx is built with `tls-rustls-aws-lc-rs`, and rustls with `prefer-post-quantum`, so its provider lists X25519MLKEM768 first (PQC-5b). | KEX | repo | sqlx offers X25519MLKEM768 first on every connection that uses TLS. On Compose, each `DATABASE_URL` ends `?sslmode=${MAGNET_DB_SSLMODE:-verify-full}&sslrootcert=...`, so TLS with certificate checking is the default; `MAGNET_DB_SSLMODE=disable` reverts it. On Helm and tofu installs the repo writes no URL: the operator sets it (Helm: PQC-5e, an optional database CA mount only). Under sqlx's default `sslmode=prefer` (a URL with no `sslmode`) sqlx switches to TLS whenever the server offers it, without checking the certificate; this likely covers managed Postgres and CloudNativePG installs whose URLs set no `sslmode`, and is unverified. `MAGNET_TLS_KX` does not apply to these connections. | Run by an agent at the owner's direction on the owner's Compose install, checkout `b18c61dc`, about 18:05Z 2026-12-04, with an `openssl` client and a query on `pg_stat_ssl`, not with sqlx. Check 4 (see [Postgres output](#postgres-output)) lists the `magnet_*` roles connected at that moment, each with `ssl` true and `TLSv1.3`. It lists only roles connected at that moment and does not show which group each used. Check 5 (18:30:22Z to 18:31:26Z): with the server set to accept only `X25519MLKEM768`, `magnet_policy_guard` (4 connections) and `magnet_computer_runtime` (6) were listed with `ssl` true. Per `deploy/services.yaml` and the `Cargo.toml` files, those two roles belong to the only services that depend on sqlx (policy-guard and computer-runtime). The output has no per-connection group and does not show when each connection was opened, so it is evidence of the hybrid group only for connections opened after the restriction took effect. Roles not connected at that moment are not covered. **A per-connection group for sqlx was not read.** |
| R6 | `services/egress-proxy/src/vm/ca.rs`, `services/computer-runtime/src/driver/firecracker/identity.rs` | Leaf certificates made with rcgen, classical keys. | SIG | repo | Classical. Waiting on upstream. | |
| R7 | `crates/exec-token`, `crates/token-verify`, `services/policy-guard/src/token/`, `services/vm-daemon/src/{keys,token}.rs`, `proto/guard/v1/key_distribution.proto`, build arg `KEYSET_ROOT_PUBKEY` in `deploy/docker/agent-vm.Dockerfile` | Exec and action tokens: PASETO v4.public, Ed25519. The root public key is baked into the VM image. | SIG | repo | Classical. Not planned yet. | |
| R8 | `services/policy-guard/src/oidc.rs` | Verifies Keycloak user tokens. Accepts RS256, RS384, ES256 and ES384 only. | SIG | repo | Classical. Waiting on upstream. | |
| R9 | `services/policy-guard/src/clients/payload_codec.rs`, `services/policy-guard/src/eval/routine_grant.rs` | AES-256-GCM and SHA-256 from `ring`. | SYM | repo | Nothing to do. | |

### R3 output

Pasted as supplied for the R3 row. The output is not in the format of `scripts/pq-probe.mjs`, and this page does not state which client printed it. See the R3 row for who ran it, where, and what it covers.

Addresses replaced with placeholders for publication; nothing else edited.

```
2026-12-04T14:46:47Z
Connecting to <proxy-address>
CONNECTION ESTABLISHED
Protocol version: TLSv1.3
Ciphersuite: TLS_AES_256_GCM_SHA384
Peer certificate: CN=github.com
Verification: OK
Negotiated TLS1.3 group: X25519MLKEM768
exit=0
2026-12-04T14:46:50Z  issuer=CN=Magnet agent VM CA  subject=CN=github.com
```

### Postgres output

Owner-reported. These checks were run by an agent session at the owner's direction on 2026-12-04, on the owner's Compose install (tag `dev`, checkout `b18c61dcc7fb27f4506fc4561f6825e31eec8d21`). They were not typed by the owner. Checks 1 to 4 ran at about 18:05Z, check 5 from 18:30:22Z to 18:31:26Z and check 6 from 18:32:05Z. The agent session adapted the commands of the checklist in `docs/self-hosting.md` ("Database TLS") to that deployment. The output was supplied by the owner and is quoted below. It was not run with `scripts/pq-probe.mjs`.

Check 1 shows that the image labels carry the sha on this run (the R2 and R3 runs earlier the same day read `unknown`), so the running code is stated by label here. This page says nothing beyond what the output shows.

What it covers and what it does not:

- Check 3 used an `openssl` client, not sqlx. It shows what the Postgres server negotiates with that client.
- Check 4 lists only the roles connected at that moment. It shows whether each connection used TLS and which TLS version, not which group it negotiated, and not which service or Rust or Node client was behind each role. So the group negotiated between the Rust services (sqlx) and Postgres was **not observed directly**.
- One value in Check 3 was filled in by hand (see the note under it).
- Check 5 lists roles and an `ssl` flag, not a group per connection. It does not cover roles not connected at that moment (for example `magnet_connector_runner`), and it does not separate sqlx connections from Node `pg` connections except by role name. By code, `magnet_policy_guard` and `magnet_computer_runtime` are the roles of the sqlx services; every other `magnet_*` role belongs to a Node service.
- Check 6 shows one refused plaintext login (one role, from one container address) and one TLS login that reached password authentication. The restart counts, the log summary and the `show` results are the owner's summary, not raw output.

Check 1, every Magnet image carries the sha:

```
b18c61dcc7fb27f4506fc4561f6825e31eec8d21 (checkout) and all 15 ghcr.io/scd-24/magnet-*:dev images (agent-registry, agent-runtime, agent-worker, computer-runtime, connector-runner, egress-proxy, event-ingestion, memory-engine, model-gateway, oauth-broker, platform-api, policy-guard, task-scheduler, tool-mcp-registry, web-app) report b18c61dcc7fb27f4506fc4561f6825e31eec8d21.
```

Check 2, stack up (18:05:19Z):

```
Up (healthy): agent-registry, agent-runtime, agent-worker, connector-runner, event-ingestion, memory-engine, minio, model-gateway, platform-api, postgres, spire-server, task-scheduler, temporal, tool-mcp-registry, vault, web-app
Up (no health check): computer-runtime, egress-proxy, keycloak, oauth-broker, policy-guard, spire-agent
Exited (0): bind-guard, computer-cold-tier-init, db-bootstrap, keycloak-realm-security, migrate, minio-init, spire-agent-preflight, spire-bootstrap, spire-socket-init, temporal-init, temporal-schema, tls-init, vault-init, vault-volume-init
temporal-ui: Exited (2) 5 days ago (not part of this deploy)
Postgres log grep for FATAL|ssl|SSL|could not (30m): no lines
temporal restarted once
```

Check 3, Postgres offers the hybrid group:

```
OpenSSL 3.5.10 1 Dec 2026 (Library: OpenSSL 3.5.10 1 Dec 2026)
client X25519MLKEM768:X25519:
Negotiated TLS1.3 group: X25519MLKEM768
New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384
Protocol: TLSv1.3
client X25519:
Peer Temp Key: X25519, 253 bits
New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384
Protocol: TLSv1.3
```

Note supplied with the output: the tool hid the second Peer Temp Key value as if it were a secret; the owner filled in X25519 as the only group that client offered.

Check 4, roles on TLS (only roles connected at that moment). Columns are role, `ssl`, TLS version, number of connections:

```
keycloak|t|TLSv1.3|1
magnet_agent_registry|t|TLSv1.3|4
magnet_computer_runtime|t|TLSv1.3|6
magnet_memory_engine|t|TLSv1.3|1
magnet_platform_api|t|TLSv1.3|6
magnet_policy_guard|t|TLSv1.3|2
magnet_runtime|t|TLSv1.3|15
magnet_task_scheduler|t|TLSv1.3|1
postgres|f||1
temporal|f||27
```

Note supplied with the output: temporal unencrypted is expected. keycloak and policy-guard logged brief connection errors during the restart.

Check 5, server restricted to `X25519MLKEM768` only, from 18:30:22Z to 18:31:26Z. The owner reported: `up -d postgres` returned rc=0, `show ssl_groups` returned `X25519MLKEM768`, postgres was healthy and the other services were up. Roles at that moment (role, `ssl`, number of connections):

```
magnet_agent_registry|t|1
magnet_computer_runtime|t|6
magnet_memory_engine|t|1
magnet_platform_api|t|2
magnet_policy_guard|t|4
magnet_runtime|t|22
magnet_task_scheduler|t|1
postgres|f|1
temporal|f|23
```

The owner then reported that the default was restored: `show ssl_groups` returned `?X25519MLKEM768:X25519:prime256v1` and postgres was healthy.

What Check 5 shows: while the server accepted only the hybrid group, these `magnet_*` roles had connections with `ssl` true. The inference (not shown by the output) is that a TLS 1.3 connection opened in that window, with the server accepting only that group, can only have used it. The output does not show when each connection was opened. It does not show the group of any connection, and it lists no `keycloak` row. `postgres` and `temporal` were not on TLS.

Check 6, plaintext refused, from 18:32:05Z. The owner reported: `MAGNET_PG_HBA_FILE=/etc/magnet/pg_hba.conf` was appended to the install's env file, and `show hba_file` returned `/etc/magnet/pg_hba.conf`. A login as `magnet_policy_guard` with `sslmode=disable` (18:32:54Z) returned (addresses replaced with placeholders for publication; nothing else edited):

```
psql: error: connection to server at "postgres" (<postgres-address>), port 5432 failed: FATAL:  pg_hba.conf rejects connection for host "<client-address>", user "magnet_policy_guard", database "magnet", no encryption
```

The same role with `sslmode=require` and a deliberately wrong password returned the line below, so TLS was accepted and the login failed at the password:

```
FATAL:  password authentication failed for user "magnet_policy_guard"
```

Follow-up at 18:36:49Z, with enforcement on (role, `ssl`, TLS version, number of connections):

```
keycloak|t|TLSv1.3|2
magnet_agent_registry|t|TLSv1.3|1
magnet_computer_runtime|t|TLSv1.3|3
magnet_memory_engine|t|TLSv1.3|1
magnet_platform_api|t|TLSv1.3|3
magnet_policy_guard|t|TLSv1.3|3
magnet_runtime|t|TLSv1.3|15
magnet_task_scheduler|t|TLSv1.3|1
postgres|f||1
temporal|f||24
```

The owner also reported that restart counts were unchanged and that the app, temporal and keycloak logs had no error lines for 4 minutes (no raw output was supplied for these two statements). Enforcement stays on for this install. The real refusal text is `pg_hba.conf rejects connection ... no encryption`.

## Node and TypeScript services

| # | Where | What | Class | Basis | State today | Verified on a live install |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| N1 | Every `fetch`, `@grpc/grpc-js`, `pg` and `ws` call; `packages/service-kit/src/{grpc,grpc-client,http}.ts` | Node's own TLS. No file in `packages`, `services`, `apps` or `scripts` sets `ecdhCurve`, `minVersion`, `ciphers` or `DEFAULT_ECDH_CURVE`, so the OpenSSL default of the Node build applies. The service image is pinned to `node:24-bookworm-slim` by digest. | KEX | repo (no settings); external (which OpenSSL is inside the image) | `packages/service-kit/src/tls-default.test.ts` pins the default: an in-memory handshake with no TLS options offers the hybrid group X25519MLKEM768 first and completes with X25519 against a peer that lacks it. Run by an agent on Node 24.5.0 to 24.22.3 (x64 Linux, official builds); on 24.22.3, the version in the service image, the handshake names `X25519MLKEM768`. Covers Node's own TLS only, not the Temporal worker connection (N2), and not a live connection between running services. | |
| N2 | `@temporalio/*` 1.25.0 | The worker connection to Temporal does not use Node's TLS. It uses the SDK's Rust core, whose default is `ring`. | KEX | external | Classical. We cannot change it. | |
| N3 | `package.json` `engines.node` is `>=24.5.0`; `.nvmrc` is `24` | Node 24.0.0 bundled OpenSSL 3.0.16. OpenSSL 3.5 arrived in 24.5.0. A developer on 24.0 to 24.4 has no ML-KEM. | KEX | repo (the settings); external (the Node release history) | `engines.node` is now `>=24.5.0`. The same test fails on Node 24.4.1 (OpenSSL 3.0.16). The floor is advisory: no `.npmrc` sets `engine-strict`, so `pnpm install` does not enforce it. | |
| N4 | `packages/service-kit/src/oidc.ts`, `jose` | Verifies Keycloak tokens. Accepts RS256, RS384, ES256 and ES384 only. | SIG | repo | Classical. Waiting on upstream. | |
| N5 | `packages/service-kit/src/license.ts`, `docs/license.md` | Licence lease signature, EdDSA. The signer is the licence server, outside this repo. | SIG | repo | Classical. Not planned yet. | |
| N6 | `packages/service-kit/src/temporal-codec.ts`, `packages/db/src/s3-sign.ts` | AES-256-GCM payload codec and HMAC request signing. | SYM | repo | Nothing to do. | |

## Infrastructure and deploy config

| # | Where | What | Class | Basis | State today | Verified on a live install |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| I1 | `deploy/proxy/Caddyfile`, `deploy/compose/proxy.yml` (`caddy:2.11.9-alpine`) | Public TLS for the single-server install. The Caddyfile sets no `curves` or `protocols`. Caddy 2.11.9's default curve list starts with X25519MLKEM768. | KEX | repo (no settings); external (Caddy default) | Offers the hybrid group by default. Never run by us. | |
| I2 | `infra/tofu/modules/cluster/main.tf` (Traefik chart 42.4.3), `deploy/helm/magnet/templates/ingress.yaml` | Public TLS on Kubernetes. No `tlsOption` or `curvePreferences` in the repo. Which Traefik the chart installs is not confirmed. | KEX | repo (no settings); unconfirmed (the default) | Probably the Go default. Unknown. | |
| I3 | `infra/keycloak/`, `deploy/compose/proxy.yml` (`KC_URL: https://keycloak:8443`), `quay.io/keycloak/keycloak:26.8.2` | Keycloak's own TLS listener and token signing. The image runs OpenJDK 21. The hybrid TLS group needs JDK 27 (JEP 527). ML-KEM and ML-DSA classes arrived in JDK 24. | KEX and SIG | external | Not hybrid. Browser traffic reaches Keycloak through I1 or I2, so the public leg is covered there. The leg behind the proxy is not. | |
| I4 | Temporal server 1.32.3 (`docker-compose.yml`) | Go server with no curve setting in its TLS config. The clients are N2 (`ring`, in the SDK's Rust core) and R2 (aws-lc-rs, hybrid group offered first, not verified live). | KEX | external | Server side probably ready. Both client kinds are not. | |
| I5 | Postgres 18, `pgvector/pgvector:0.8.7-pg18-trixie`; `docker-compose.yml`, `infra/postgres/pg_hba.conf`, `.env.example` | Compose starts it with `ssl=on` (`MAGNET_PG_SSL`, default `on`), a certificate from `tls-init`, `ssl_groups` `?X25519MLKEM768:X25519:prime256v1` (`MAGNET_PG_SSL_GROUPS`) and `ssl_min_protocol_version=TLSv1.2`. The leading `?` makes OpenSSL ignore a group name it does not know, so a server whose OpenSSL lacks the hybrid group would start with classical groups only. `hba_file` is `MAGNET_PG_HBA_FILE`, default the image's own file; `infra/postgres/pg_hba.conf` (loopback and the local socket inside the Postgres container are trusted; `temporal` and `keycloak` connect with a password only, from any address; every other role, including the superuser and roles added later, must use TLS from other hosts, and plaintext TCP from them is refused) applies only when that is set to `/etc/magnet/pg_hba.conf`. `infra/tofu` has no `force_ssl` or `sslmode`. | KEX | repo (Compose files, `pg_hba.conf`); external (OpenSSL group handling; tofu `DATABASE_URL`) | Compose offers TLS with the hybrid group first by default. The `pg_hba.conf` plaintext refusal is **off by default**. On that install it was switched on at 18:32Z and one plaintext login (one role) was refused; where it is on, `temporal` and `keycloak` keep a password-only rule and can connect without TLS. On tofu installs (CloudNativePG, RDS, Cloud SQL) the Node `pg` clients depend on `sslmode` in `DATABASE_URL`, which comes from a secret outside the repo, so whether those connections use TLS is **unverified**. The object store (I12) is separate and has no TLS. | Run by an agent at the owner's direction on the owner's Compose install, checkout `b18c61dc`, about 18:05Z 2026-12-04 (output under [Postgres output](#postgres-output)). Check 3: the server negotiated `X25519MLKEM768` with an OpenSSL 3.5.10 client offering `X25519MLKEM768:X25519`, and X25519 with a client offering only X25519 (one value in that output was filled in by hand; see the note there). The client was `openssl`, not sqlx. Check 4: the `magnet_*` roles listed and `keycloak` were connected over TLSv1.3; `temporal` and `postgres` were not encrypted. Check 5 (18:30:22Z to 18:31:26Z): the server accepted only `X25519MLKEM768`, and the `magnet_*` roles connected at that moment were listed with `ssl` true (it shows no per-connection group). Check 6 (from 18:32:05Z): with `hba_file` set to `/etc/magnet/pg_hba.conf`, a `sslmode=disable` login as `magnet_policy_guard` was refused with `pg_hba.conf rejects connection ... no encryption`, and a `sslmode=require` login with a wrong password failed at password authentication; the 18:36:49Z follow-up listed `keycloak` and the `magnet_*` roles on TLSv1.3 and `temporal` and `postgres` not on TLS. The `postgres|f||1` row in that follow-up was not attributed to a client address; it is probably the loopback or local-socket trust rule in `infra/postgres/pg_hba.conf`, which is unconfirmed. Owner-reported; output under [Postgres output](#postgres-output). |
| I6 | Vault 2.2.2, `infra/vault/config.hcl` | The listener sets `tls_min_version = "tls12"` and no curve list. Node clients would get the hybrid group; Rust clients (R1) cannot. | KEX | repo (listener settings); external (Go default) | Server side probably ready. | |
| I7 | SPIRE 1.16.0, `infra/spire/{server,agent}.conf` | Issues the workload certificates for all internal mTLS. No `ca_key_type` is set. Classical key types only. | SIG | repo (no setting); external (key types) | Classical. Waiting on upstream. | |
| I8 | `scripts/dev-tls-init.mjs`, `scripts/dev-all-tls.mjs` | Dev CA and certificates, `prime256v1`. | SIG | repo | Classical. | |
| I9 | `infra/tofu/modules/dns-tls` (cert-manager, Let's Encrypt) | Public certificates. No public CA issues ML-DSA certificates yet. | SIG | external | Classical. Waiting on upstream. | |
| I10 | `deploy/backup/{backup.sh,restore.sh,README.md}`, `deploy/update.sh`, `scripts/backup.test.mjs` | `backup.sh` accepts by default only post-quantum `age` recipients (`age1pq1...`, `age1tagpq1...`; needs age 1.3.0 or newer). A classical `age1...`, `ssh-ed25519` or `ssh-rsa` recipient is refused unless `--allow-legacy-recipient` is given (`update.sh` passes the flag through). | KEX (file encryption) | repo | Post-quantum for new backups made with a post-quantum recipient. Classical for every backup made before this change and for every backup made with `--allow-legacy-recipient`. Not run on a real Docker host. | |
| I11 | `infra/tofu/providers/hetzner/main.tf` (`tls_private_key` ED25519), SSH tunnels in `deploy/proxy/README.md` and `deploy/install.sh` | SSH is run by the operator's own client and server. The repo sets no SSH algorithms. | KEX and SIG | repo (no settings); unconfirmed (OpenSSH defaults) | Unknown. The operator's OpenSSH decides. | |
| I12 | `SHARED_FILES_S3_ENDPOINT: http://minio:9000` (`deploy/services.yaml`, `docker-compose.yml`) | Object store over plain HTTP inside the Compose network. | none | repo | **No TLS.** | |
| I13 | `infra/tofu/envs/prod/encryption.tf` | State encryption, AWS KMS `AES_256`, AES-GCM. | SYM | repo | Nothing to do. | |
| I14 | `.github/workflows/` | No image or artifact signing: no cosign, sigstore or attestation (0 hits). Images are pinned by sha256 digest. | none | repo | Nothing to migrate. | |
| I15 | Git | Commits on main carry a signature the plan author's checkout could not check. The repo configures no signing. | SIG | unconfirmed | GitHub's, not ours. | |

The repo has no Redis or Valkey. Passwords are hashed by Keycloak and secrets at rest are in Vault. Both are symmetric or hash-based and are out of scope.

## What was measured

The plan's author measured these on one agent VM on 3 Dec 2026. They are not live-install results and nothing here was re-run for this page. The one exception is the Node line, which was repeated for this page on Node 26.14.0 (see the pull request).

- rustls 0.23.46: the `ring` provider has no ML-KEM. The `aws-lc-rs` provider has the hybrid group in its list, but with its default order two such peers still negotiated X25519. Whether a hybrid group is used depends on the client's group order.
- Node 26.14.0 with OpenSSL 3.5.9, in-memory handshake, no options: `X25519MLKEM768`. With `ecdhCurve: 'X25519'` on either side: X25519.
- Outbound from that VM with Node defaults: `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com` gave X25519MLKEM768. `github.com` and `slack.com` gave X25519. `login.microsoftonline.com` gave secp384r1. That VM goes out through Magnet's egress path, so the `github.com` and `slack.com` lines may describe our proxy and not the site.
- Node 24.22.3 was **not** measured.

## Running the probe

`scripts/pq-probe.mjs` connects to each `host:port` with Node's TLS defaults and prints one line per target:

```
node scripts/pq-probe.mjs api.anthropic.com:443
api.anthropic.com:443 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256
```

Options:

- `--servername <name>`: the name to send and check. Needed when you connect by IP address.
- `--ca <file>`: a CA file to trust, for the dev CA or the SPIRE bundle.
- `--cert <file> --key <file>`: a client certificate, for mTLS listeners. The key is read and never printed.
- `--require-hybrid`: also exit with code 2 when a target answers with a group that is not a hybrid.

Exit codes: 0 when every target answered (also when a target is classical), 1 for a usage error, 2 when any target failed (connection refused, timeout, certificate error, an unreadable `--ca`, `--cert` or `--key` file), with or without `--require-hybrid`. With `--require-hybrid`, 2 also covers a target that answered with a group that is not a hybrid.

What the probe tells you, and what it does not:

- It shows what **Node as a client** negotiates with a server. It cannot show what a Rust client negotiates.
- It reports the key exchange group and the signature algorithm of the server certificate. It says nothing about tokens, backups or data at rest.
- It cannot test Postgres, which starts TLS only after a plaintext request (use checklist step 3 in `docs/self-hosting.md`, `openssl s_client -starttls postgres`), or the object store, which has no TLS.
- A group is labelled `hybrid` only when its name is a classical group followed by ML-KEM (`X25519MLKEM768`, `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`), and `classical` only for well-known classical groups. Any other group name is printed as Node reports it, with no label.
- A hybrid line means this one connection, from this client, at this moment. It does not mean the service always negotiates it.

To fill the "Verified" column, run the probe against the live install (Caddy on 443, Keycloak on 8443, Vault, the Temporal frontend, each Rust service) and paste the output with the date, the install version and `node --version`. Only four rows have been observed live so far, all on 2026-12-04: R2 (by an agent, at the owner's direction, with the probe), R3 (the VM-to-proxy leg only, by an agent in its own VM, with a client that is not the probe), and R5 and I5 (by an agent session, at the owner's direction, with an `openssl` client, SQL queries and `psql` logins, not the probe; owner-reported); no other row has.

## Sources

External pages the plan used. None was re-opened for this page.

- Joint statement of Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft, OpenAI and Oracle, 2 Dec 2026, and the ONCD, NSA and CISA statement of the same day. Neither names an algorithm or a date.
- NIST FIPS 203 (ML-KEM), FIPS 204 (ML-DSA), FIPS 205 (SLH-DSA).
- NIST IR 8547, "Transition to Post-Quantum Cryptography Standards".
- Executive Order 14412: the dates quoted to the plan author have no URL and were not checked.
- NSA CNSA 2.0: the page could not be read and is not used.

The order "key exchange first, signatures later" comes from NIST's own reasoning about recorded traffic, not from the joint statements.
