# Post-quantum cryptography status

This page says what Magnet's connections and signatures use today, and what is not covered. It is an inventory. It is not a claim that Magnet is protected against quantum computers. Read [What we do not claim](#what-we-do-not-claim) before you quote anything from it.

- **Written against:** `origin/main` `2ea08564a73533ae928241845fca3370181508a6`. The inventory was first read at `33f6909b`. The 9 files that changed between the two are contribution documents, the PR template and two infra tests, not the code listed here. Rows changed since then were changed in these commits (the rows do not name them): N1 and N3 at `f628d8f4` (#1393), I10 at `0de9b28d` (#1395), R1 to R4, I4 and the Rust pins at `58f9e47a` (#1397). The Verified cells of R2 and R3 and the text about them were changed by PQC-3b part C (Refs #1391), the change that adds this sentence.
- **Source of the inventory:** the PQC plan of 3 Dec 2026 (not stored in the repo), package PQC-1.
- **Live checks:** R2 (2026-12-04, run by an agent at the owner's direction) and R3 (2026-12-04, VM-to-proxy leg only, run by plan-mag in an agent VM). All other cells are empty. A cell is filled only when the [probe](#running-the-probe) output from a running install is pasted into it. The R3 output came from another client, not the probe, and is marked as such under [R3 output](#r3-output).

## Not covered

Today the following are **not** protected by a hybrid key exchange, or are not encrypted at all.

- **Rust services.** The code builds all TLS in the five Rust services on rustls with the aws-lc-rs provider and lists X25519MLKEM768 first, then X25519, secp256r1 and secp384r1. This includes the egress proxy's connections to the internet (R1) and all internal mTLS (R2 to R4). On 2026-12-04 an agent ran the [probe](#running-the-probe) at the owner's direction against a live install (example-install, stack at cc832eb0; the image revision labels read `unknown`, so the code is stated by the owner's host, not by label): the four host-side R2 listeners negotiated X25519MLKEM768 with a Node client (see the R2 row). R1 and R4 were not observed live; treat them as classical. R3 was observed on one VM-to-proxy connection only (see the R3 row), which says nothing about the proxy's outbound leg (R1). Database connections from the Rust services are covered by R5 only: sqlx is built with TLS on aws-lc-rs and offers X25519MLKEM768 first whenever a connection uses TLS, but whether one does depends on the `sslmode` of each `DATABASE_URL` (see R5), and MAGNET_TLS_KX does not apply to them. A peer that does not support the hybrid group, and a guest running an older VM image, still negotiate X25519. Setting `MAGNET_TLS_KX=classical` on a service removes the hybrid group from its list without a rebuild (empty or unset keeps it; any other value stops the service at start). The vm-daemon in the guest reads no such setting from the host stack today and keeps the default, but a classical host makes every host-to-guest connection classical. Certificates and signatures stay classical.
- **Postgres.** From the Rust services (R5), sqlx is built with TLS on aws-lc-rs and offers X25519MLKEM768 first on every connection that uses TLS. That is not only when a URL asks for TLS: under sqlx's default `sslmode=prefer` (a URL with no `sslmode`), sqlx also switches to TLS whenever the server offers it, and in that mode it does not check the server certificate. This likely covers managed Postgres (RDS, Cloud SQL) and CloudNativePG installs, whose servers offer TLS, if their URLs set no `sslmode`; that is unverified. `MAGNET_TLS_KX` does not apply to these connections. No shipped URL sets `sslmode`. The bundled Postgres has no `ssl=on` (I5). On Compose the connection is plain text on the Compose network. On tofu installs (CloudNativePG, RDS, Cloud SQL) the Node `pg` clients depend on `sslmode` in `DATABASE_URL`, which comes from a secret outside the repo, so that is unverified.
- **Temporal worker connection from Node (N2).** It uses the Temporal SDK's Rust core with `ring`. We cannot change it.
- **Keycloak's own listener (I3).** The image runs OpenJDK 21. The connection from the reverse proxy to Keycloak is not hybrid.
- **The bundled object store (I12).** Plain HTTP inside the Compose network.
- **Backups (I10).** New backups default to post-quantum `age` recipients. Every backup made before that change, and every backup made with `--allow-legacy-recipient`, is encrypted to a classical `age1...`, `ssh-ed25519` or `ssh-rsa` recipient and stays readable later by whoever holds a copy. Nothing re-encrypts or deletes them; the operator decides (`deploy/backup/README.md`, "Backups made before this change").
- **Every signature.** Certificates (SPIRE, the dev CA, Let's Encrypt), exec and action tokens (Ed25519), Keycloak tokens (RS256, ES256) and licence leases (EdDSA) all use classical algorithms. A hybrid key exchange does not change that.
- **Any peer that lacks the hybrid group.** The connection falls back to a classical key exchange.
- **SSH used by operators (I11).** Depends on the operator's own OpenSSH version. Not checked.

## What we do not claim

Until each item above is done **and** shown on a live install with the probe or the named test, no README, website, UI text, sales answer, pull request or issue may say that Magnet is safe against quantum computers, in any wording. That covers the phrases "quantum" with "safe", "proof" or "resistant", and "post-quantum" with "secure". It also covers saying that Magnet complies with FIPS 203, 204 or 205, CNSA 2.0, or CISA or NIST guidance.

- **No "Magnet uses post-quantum cryptography".** At best, a hybrid key exchange is offered on connections where both ends support it. Authentication stays classical everywhere.
- **No "FIPS 203 compliant" or "FIPS validated".** ML-KEM-768 inside X25519MLKEM768, through aws-lc-rs or OpenSSL, is not a validated module and is not a compliance statement.
- **No "all traffic".** Postgres, the Temporal worker connection, Keycloak behind the proxy, the bundled object store and any peer without the group are outside.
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

Pins in `Cargo.toml`: rustls `aws_lc_rs`, tokio-rustls `aws_lc_rs`, tonic `tls-aws-lc`, reqwest `rustls-no-provider`, rcgen `ring` (certificate generation) and policy-guard's direct `ring` dependency (R9), sqlx without a TLS feature, jsonwebtoken `rust_crypto`. `Cargo.lock`: rustls 0.23.46, tokio-rustls 0.26.6, tonic 0.14.9, reqwest 0.13.5, rcgen 0.14.10, aws-lc-rs 1.19.0, aws-lc-sys 0.47.0, ring 0.17.14, rustls-webpki 0.103.17, sqlx 0.9.0. `aws-lc-rs` and `aws-lc-sys` are in `Cargo.lock` next to `ring`, which stays for rcgen, policy-guard and the webpki and x509 crates (repo, read in `Cargo.toml` and `Cargo.lock` at `58f9e47a`, the merge of #1397; the commit in "Written against" above predates this paragraph).

| # | Where | What | Class | Basis | State today | Verified on a live install |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| R1 | `crates/service-kit/src/http_client.rs` | Every outbound HTTPS call from Rust: egress proxy to the internet, oauth-broker token endpoints and Vault, policy-guard JWKS, computer-runtime object store. Built with the aws-lc-rs provider from `service_kit::tls_provider`. | KEX | repo | Code offers X25519MLKEM768 first, then X25519, secp256r1, secp384r1; a server without the hybrid group gets X25519. Switch: `MAGNET_TLS_KX=classical` (empty keeps the hybrid group). In-memory handshake tests only; **not verified on a live install**. | |
| R2 | `crates/service-kit/src/mtls_stream.rs`, `mtls.rs` | Internal mTLS. tonic servers in `services/{computer-runtime,policy-guard,oauth-broker,egress-proxy,vm-daemon}/src/main.rs`; tonic clients and raw rustls in the same crates. Provider, tonic feature (`tls-aws-lc`) and `install_default()` in each `main`. | KEX | repo | X25519MLKEM768 offered first by both ends. A Node client offering the hybrid group first got X25519MLKEM768 from the four host-side listeners (policy-guard, egress-proxy, oauth-broker, computer-runtime) on a live install (see the Verified cell); the vm-daemon listener (R4) was not probed. Rust-to-Rust connections use the same list but were not observed directly. A mixed-version pair falls back to X25519. | `policy-guard:4201 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`egress-proxy:4211 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`oauth-broker:4221 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`computer-runtime:4241 protocol=TLSv1.3 group=X25519MLKEM768 (hybrid) certificate-signature=ecdsa-with-SHA256`<br>`exit=0`<br>— 2026-12-04 14:42Z, example-install at cc832eb0 (PR #1398, includes PQC-3), run by an agent at the owner's direction. The image revision labels read `unknown`, so the running code is stated by the owner's host (cc832eb0), not by label. Run in agent session agent-host, tag dev. Probe container: Node v24.23.0, OpenSSL 3.5.9 (image `node:24-bookworm-slim`, digest sha256:f3690d9d…, as reported by the owner). |
| R3 | `services/egress-proxy/src/vm/ca.rs` | TLS the egress proxy terminates for agent VMs (the VM CA). | KEX | repo | Code offers the same group list as R1 to the VMs. A guest client decides the group from its own list. Observed live on one VM-to-proxy connection only (see the Verified cell); otherwise in-memory handshake tests only. | Run by plan-mag in its agent VM 01XXXXXXXXXXXXXXXXXXXXXX01 (image 116e0841) on the example-install install (tag dev, `cc832eb0`), 2026-12-04 14:46:47Z. Install placement confirmed by the owner from that install's database (VM recorded running there at 14:46:22Z, rechecked 15:24Z). The VM's process was restarted at 14:58Z, after this test; the owner did not inspect inside the VM. The image revision labels read `unknown`, so the running code is stated by the owner's host (`cc832eb0`), not by label. Output below, under [R3 output](#r3-output). Covers the VM→egress-proxy leg only (the proxy terminated the connection, issuer `CN=Magnet agent VM CA`). The proxy's outbound leg (R1) and the in-VM daemon (R4) are not covered. |
| R4 | `services/vm-daemon` | Guest side of the desktop gRPC, over vsock or TCP. Built into the agent-VM image. | KEX | repo | Code offers the same group list. Reaches a guest only with a rebuilt VM image (`pnpm vm:image`) and recreated VMs; until then host and guest use X25519. The guest keeps the default group list. **Not built into an image or verified on a live install.** | |
| R5 | sqlx, every Rust service with `DATABASE_URL` | Postgres. | KEX | repo | sqlx is built with TLS on aws-lc-rs and offers X25519MLKEM768 first on every connection that uses TLS. That is not only when a URL asks for TLS: under sqlx's default `sslmode=prefer` (a URL with no `sslmode`), sqlx also switches to TLS whenever the server offers it, and in that mode it does not check the server certificate. This likely covers managed Postgres (RDS, Cloud SQL) and CloudNativePG installs, whose servers offer TLS, if their URLs set no `sslmode`; that is unverified. `MAGNET_TLS_KX` does not apply to these connections. No shipped URL sets `sslmode`. | |
| R6 | `services/egress-proxy/src/vm/ca.rs`, `services/computer-runtime/src/driver/firecracker/identity.rs` | Leaf certificates made with rcgen, classical keys. | SIG | repo | Classical. Waiting on upstream. | |
| R7 | `crates/exec-token`, `crates/token-verify`, `services/policy-guard/src/token/`, `services/vm-daemon/src/{keys,token}.rs`, `proto/guard/v1/key_distribution.proto`, build arg `KEYSET_ROOT_PUBKEY` in `deploy/docker/agent-vm.Dockerfile` | Exec and action tokens: PASETO v4.public, Ed25519. The root public key is baked into the VM image. | SIG | repo | Classical. Not planned yet. | |
| R8 | `services/policy-guard/src/oidc.rs` | Verifies Keycloak user tokens. Accepts RS256 and ES256 only. | SIG | repo | Classical. Waiting on upstream. | |
| R9 | `services/policy-guard/src/clients/payload_codec.rs`, `services/policy-guard/src/eval/routine_grant.rs` | AES-256-GCM and SHA-256 from `ring`. | SYM | repo | Nothing to do. | |

### R3 output

Pasted as supplied for the R3 row. The output is not in the format of `scripts/pq-probe.mjs`, and this page does not state which client printed it. See the R3 row for who ran it, where, and what it covers.

```
2026-12-04T14:46:47Z
Connecting to 198.18.0.14
CONNECTION ESTABLISHED
Protocol version: TLSv1.3
Ciphersuite: TLS_AES_256_GCM_SHA384
Peer certificate: CN=github.com
Verification: OK
Negotiated TLS1.3 group: X25519MLKEM768
exit=0
2026-12-04T14:46:50Z  issuer=CN=Magnet agent VM CA  subject=CN=github.com
```

## Node and TypeScript services

| # | Where | What | Class | Basis | State today | Verified on a live install |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| N1 | Every `fetch`, `@grpc/grpc-js`, `pg` and `ws` call; `packages/service-kit/src/{grpc,grpc-client,http}.ts` | Node's own TLS. No file in `packages`, `services`, `apps` or `scripts` sets `ecdhCurve`, `minVersion`, `ciphers` or `DEFAULT_ECDH_CURVE`, so the OpenSSL default of the Node build applies. The service image is pinned to `node:24-bookworm-slim` by digest. | KEX | repo (no settings); external (which OpenSSL is inside the image) | `packages/service-kit/src/tls-default.test.ts` pins the default: an in-memory handshake with no TLS options offers the hybrid group X25519MLKEM768 first and completes with X25519 against a peer that lacks it. Run by an agent on Node 24.5.0 to 24.22.3 (x64 Linux, official builds); on 24.22.3, the version in the service image, the handshake names `X25519MLKEM768`. Covers Node's own TLS only, not the Temporal worker connection (N2), and not a live connection between running services. | |
| N2 | `@temporalio/*` 1.25.0 | The worker connection to Temporal does not use Node's TLS. It uses the SDK's Rust core, whose default is `ring`. | KEX | external | Classical. We cannot change it. | |
| N3 | `package.json` `engines.node` is `>=24.5.0`; `.nvmrc` is `24` | Node 24.0.0 bundled OpenSSL 3.0.16. OpenSSL 3.5 arrived in 24.5.0. A developer on 24.0 to 24.4 has no ML-KEM. | KEX | repo (the settings); external (the Node release history) | `engines.node` is now `>=24.5.0`. The same test fails on Node 24.4.1 (OpenSSL 3.0.16). The floor is advisory: no `.npmrc` sets `engine-strict`, so `pnpm install` does not enforce it. | |
| N4 | `packages/service-kit/src/oidc.ts`, `jose` | Verifies Keycloak tokens. Accepts RS256 and ES256 only. | SIG | repo | Classical. Waiting on upstream. | |
| N5 | `packages/service-kit/src/license.ts`, `docs/license.md` | Licence lease signature, EdDSA. The signer is the licence server, outside this repo. | SIG | repo | Classical. Not planned yet. | |
| N6 | `packages/service-kit/src/temporal-codec.ts`, `packages/db/src/s3-sign.ts` | AES-256-GCM payload codec and HMAC request signing. | SYM | repo | Nothing to do. | |

## Infrastructure and deploy config

| # | Where | What | Class | Basis | State today | Verified on a live install |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| I1 | `deploy/proxy/Caddyfile`, `deploy/compose/proxy.yml` (`caddy:2.11.9-alpine`) | Public TLS for the single-server install. The Caddyfile sets no `curves` or `protocols`. Caddy 2.11.9's default curve list starts with X25519MLKEM768. | KEX | repo (no settings); external (Caddy default) | Offers the hybrid group by default. Never run by us. | |
| I2 | `infra/tofu/modules/cluster/main.tf` (Traefik chart 42.4.3), `deploy/helm/magnet/templates/ingress.yaml` | Public TLS on Kubernetes. No `tlsOption` or `curvePreferences` in the repo. Which Traefik the chart installs is not confirmed. | KEX | repo (no settings); unconfirmed (the default) | Probably the Go default. Unknown. | |
| I3 | `infra/keycloak/`, `deploy/compose/proxy.yml` (`KC_URL: https://keycloak:8443`), `quay.io/keycloak/keycloak:26.8.2` | Keycloak's own TLS listener and token signing. The image runs OpenJDK 21. The hybrid TLS group needs JDK 27 (JEP 527). ML-KEM and ML-DSA classes arrived in JDK 24. | KEX and SIG | external | Not hybrid. Browser traffic reaches Keycloak through I1 or I2, so the public leg is covered there. The leg behind the proxy is not. | |
| I4 | Temporal server 1.32.2 (`docker-compose.yml`) | Go server with no curve setting in its TLS config. The clients are N2 (`ring`, in the SDK's Rust core) and R2 (aws-lc-rs, hybrid group offered first, not verified live). | KEX | external | Server side probably ready. Both client kinds are not. | |
| I5 | Postgres 18, `pgvector/pgvector:0.8.7-pg18-trixie` | No `ssl=on` anywhere in the repo. Its `ssl_groups` default has no ML-KEM even when TLS is on. `infra/tofu` has no `force_ssl` or `sslmode`. | KEX | repo (no TLS in Compose; sqlx without a TLS feature); external (default groups; tofu `DATABASE_URL`) | **No TLS** applies to Compose and to the Rust services only (sqlx is built without a TLS feature). On tofu installs (CloudNativePG, RDS, Cloud SQL) the Node `pg` clients depend on `sslmode` in `DATABASE_URL`, which comes from a secret outside the repo, so whether those connections use TLS is **unverified**. Needs an owner decision. | |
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
- It cannot test Postgres or the object store, which have no TLS.
- A group is labelled `hybrid` only when its name is a classical group followed by ML-KEM (`X25519MLKEM768`, `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`), and `classical` only for well-known classical groups. Any other group name is printed as Node reports it, with no label.
- A hybrid line means this one connection, from this client, at this moment. It does not mean the service always negotiates it.

To fill the "Verified" column, run the probe against the live install (Caddy on 443, Keycloak on 8443, Vault, the Temporal frontend, each Rust service) and paste the output with the date, the install version and `node --version`. Only two rows have been observed live so far, both on 2026-12-04: R2 (by an agent, at the owner's direction, with the probe) and R3 (the VM-to-proxy leg only, by plan-mag in an agent VM, with a client that is not the probe); no other row has.

## Sources

External pages the plan used. None was re-opened for this page.

- Joint statement of Amazon, Anthropic, Apple, Cloudflare, Google, Microsoft, OpenAI and Oracle, 2 Dec 2026, and the ONCD, NSA and CISA statement of the same day. Neither names an algorithm or a date.
- NIST FIPS 203 (ML-KEM), FIPS 204 (ML-DSA), FIPS 205 (SLH-DSA).
- NIST IR 8547, "Transition to Post-Quantum Cryptography Standards".
- Executive Order 14412: the dates quoted to the plan author have no URL and were not checked.
- NSA CNSA 2.0: the page could not be read and is not used.

The order "key exchange first, signatures later" comes from NIST's own reasoning about recorded traffic, not from the joint statements.
