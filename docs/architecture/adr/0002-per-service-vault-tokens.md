# 0002: Per-service Vault tokens and policies

Status: Proposed; slices 1 and 2 are merged, but no separate acceptance decision is recorded. Slice 3 (Kubernetes auth or AppRole) is not started (Refs #819). Slice 1 (Compose: three tokens, policies in `infra/vault/policies/`) is implemented. Slice 2 (Helm) ships the policies and the render check (#993) and `infra/vault/helm-issue-tokens.sh`, which issues the three tokens and revokes the ones they replace, including an old shared token (operator step, not part of `helm install`), records each accessor (in the entry and in a ledger at `magnet-ops/vault-accessors/<svc>`) and revokes by accessor. Slice 3 is not.

## Context

This section describes the state before slices 1 and 2.

Three services call Vault KV v2 at `secret/`: model-gateway, oauth-broker and egress-proxy.

- **Compose:** `infra/vault/init.sh` creates one orphan token with the id `$VAULT_DEV_ROOT_TOKEN` and the policy `magnet-services` (`infra/vault/magnet-services.hcl`). All three services get that same token as `VAULT_TOKEN`. Its lifetime is `VAULT_SERVICES_TOKEN_TTL` (default `87600h`); since #819 the services renew it (see below).
- **Helm:** each service already reads its own token from its own Vault path (`magnet/<svc>/vault` in `deploy/services.yaml`). The chart does not define what policy sits behind each token, so an operator can give all three the same broad token.
- `magnet-services` is no longer root (#819 slice), but it is the union of what the three services need: create, read and update on `secret/data/users/*`, and read, list and delete on `secret/metadata/users/*`.

**Why it matters:** if any one of the three services is compromised, the shared token gives the attacker read, write and delete on every user's secrets of every kind. egress-proxy is the most exposed of the three, because it parses traffic from user VMs. Today a compromise there means it can also overwrite LLM keys and OAuth refresh records, and delete any user's secrets. With a per-service policy it could only read credentials, which it already sees in clear when it injects them.

## What each service does in Vault (from the code at b07c165a; unchanged at 432dc631)

Paths are relative to the KV v2 mount `secret/`. `<uid>` is one path segment. In a Vault policy that segment is matched with `+`.

| Service | data/ (GET read, POST write) | metadata/ | Source |
|---|---|---|---|
| model-gateway | read and write `users/<uid>/llm/*`, `users/<uid>/llm-pending/*`, `users/<uid>/creds/user.*` and `creds/web-search` (never `creds/conn.*`, which is oauth-broker's), `users/<uid>/hosts/*` | GET on `creds/web-search` only (presence check, `readPresence`); DELETE on `llm/*`, `llm-pending/*`, `creds/user.*`, `creds/web-search`, `hosts/*` (`hosts/*` through `writeIndex` with an empty route list) | `services/model-gateway/src/vault.ts` (`call('data'\|'metadata', …)`, `secretPath` dirs `llm`, `llm-pending`, `creds`), `vault-hosts.ts` (`creds`, `hosts`) |
| oauth-broker | write only (POST, never GET) `users/<uid>/creds/conn.*`; read and write `users/<uid>/oauth/conn.*`; CAS writes (`options.cas`) on `oauth/` | LIST `users/` and `users/<uid>/oauth/`; DELETE `creds/conn.*` and `oauth/conn.*` | `services/oauth-broker/src/vault.rs` (`list_keys`, `cas_put_refresh`, the two `delete` calls) |
| egress-proxy | read only: `users/<uid>/creds/*` (both `user.*` and `conn.*`) and `users/<uid>/hosts/*` | none | `services/egress-proxy/src/credentials.rs` (`get` on `secret/data/…` only) |

No service calls `sys/` or `auth/` except `auth/token/renew-self` on its own token (#819): model-gateway (`vault-token-renew.ts`), oauth-broker and egress-proxy (`crates/service-kit/src/vault_renew.rs`, started from `VaultStore::spawn_renewal`). Each renews at once, then at half of the lease Vault reports, and stops with an error log when Vault answers 400 or 403 or the token is not renewable. Vault's built-in `default` policy, which every token made with `-policy` keeps, already allows that one path, so no policy here needs `auth/token/*`. Renewing does not lift the token's max TTL (the system `max_lease_ttl` unless the token has an explicit max): a renewed token still ends there and needs a new one. Both creation paths therefore set `-explicit-max-ttl` (`VAULT_SERVICES_TOKEN_MAX_TTL`: default `87600h` on Compose, the TTL on Helm), so the TTL is the renewal window and the max TTL is the hard ceiling and the rotation interval. Not yet checked against a live Vault.

### Answered questions (review on PR #966)
1. **Does egress-proxy read `creds/conn.*`? Yes.** `VaultStore::resolve_record` reads `creds/<handle>` for any handle that passes `safe_handle`, with no `user.` check; a connection-bound MCP server or OAuth connector has the handle `conn.<id>`. The `user.` restriction applies only to the `hosts/` index (`USER_HANDLE_PREFIX`). egress-proxy keeps `read` on `creds/*`. Narrowing it to `creds/user.*` would break every connection with 502 `credential_unavailable`.
2. **Does model-gateway ever LIST? No.** Every call goes through `makeCall` in `src/vault.ts` with GET, POST or DELETE, and there is no `?list=true`. It gets no `list`.

## Decision (proposed)

Replace the one shared policy with three policies, one token per service. Each policy grants only the rows above.

`infra/vault/policies/model-gateway.hcl`:
```hcl
path "secret/data/users/+/llm/*"           { capabilities = ["create", "read", "update"] }
path "secret/data/users/+/llm-pending/*"   { capabilities = ["create", "read", "update"] }
path "secret/data/users/+/creds/user.*"    { capabilities = ["create", "read", "update"] }
path "secret/data/users/+/creds/web-search" { capabilities = ["create", "read", "update"] }
path "secret/data/users/+/hosts/*"         { capabilities = ["create", "read", "update"] }
path "secret/metadata/users/+/llm/*"         { capabilities = ["delete"] }
path "secret/metadata/users/+/llm-pending/*" { capabilities = ["delete"] }
path "secret/metadata/users/+/creds/user.*"     { capabilities = ["delete"] }
path "secret/metadata/users/+/creds/web-search" { capabilities = ["read", "delete"] }
path "secret/metadata/users/+/hosts/*"       { capabilities = ["delete"] }
```
`delete` on `hosts/*` is needed: `writeIndex` in `vault-hosts.ts` removes the index through a metadata DELETE when the last route of a host goes (from `deleteUserSecret` and `putHostRoutes`). Metadata `read` is used only by the presence check on `creds/web-search`. `creds/conn.*` is not granted (#819 F1): only oauth-broker writes it and egress-proxy reads it.

`infra/vault/policies/oauth-broker.hcl`:
```hcl
path "secret/data/users/+/creds/conn.*"     { capabilities = ["create", "update"] }
path "secret/data/users/+/oauth/conn.*"     { capabilities = ["create", "read", "update"] }
path "secret/metadata/users/"               { capabilities = ["list"] }
path "secret/metadata/users/+/oauth/"       { capabilities = ["list"] }
path "secret/metadata/users/+/creds/conn.*" { capabilities = ["delete"] }
path "secret/metadata/users/+/oauth/conn.*" { capabilities = ["delete"] }
```

`infra/vault/policies/egress-proxy.hcl`:
```hcl
path "secret/data/users/+/creds/*" { capabilities = ["read"] }
path "secret/data/users/+/hosts/*" { capabilities = ["read"] }
```

**The LIST on `users/` is a real limit.** oauth-broker's refresh sweep needs to enumerate users. That leaks user ids to that service, but not secret values. It is a smaller grant than today's `list` on all of `metadata/users/*`.

### Rollout in slices (each one PR)

1. **Compose: three tokens.** `init.sh` writes the three policies and creates three tokens. Each has the same fail-closed checks it has today: its id comes from `.env`, it is revoked and recreated if its policies differ, and creation is refused if the id equals the root token. `services.generated.yml` (through `deploy/services.yaml`) gives each service its own variable. Keep `magnet-services` and `VAULT_DEV_ROOT_TOKEN` for one release as a deprecated fallback, then revoke them. (**As built:** the revoke is opt-in. The shared token stays until the operator sets `VAULT_REVOKE_SHARED_TOKEN=1`; after that `init.sh` does not create it again.) Static tests in `infra/vault-init.test.ts`: no policy contains `sys/`, `auth/` or `sudo`; egress-proxy has only `read`; no two services share a token variable.
2. **Helm: document and check the policies.** Ship the three HCL files with the chart, or in `infra/tofu` for the Vault module, and state in `deploy/helm/magnet/README.md` that each `magnet/<svc>/vault` token must be issued with its own policy. If the tofu Vault module manages policies, create them there.
3. **Short-lived credentials.** Use Kubernetes auth (Helm: role bound to the service account, `token_ttl` in hours, renewed by Vault Agent or by the service) or AppRole (Compose). This needs renewal code in the two Rust services and in model-gateway, and testing against a live Vault, so it comes last.

### Unseal key and root token on `vault-init-data` (the other half of the #819 item)

**Compose:** Compose is declared dev-grade in the README, so this is accepted there. Done in #1020: `init.sh` no longer stores the initial root token. It uses it in memory on the first run, and on later runs makes a short-lived root token from the unseal key (`vault operator generate-root`). It revokes that token when the script exits, however it exits, and deletes a `root-token` file left by an older install after revoking the token in it. **Remaining limit:** the unseal key (one share, threshold 1) stays on the same volume, so anyone with root on the host can still make a root token the same way. This removes a standing credential, not host-root access to Vault. Closing that needs the unseal key off the host (customer key service or manual unseal), which is a separate decision (#1020, decision 2).

**Helm/production:** must not use `infra/vault/init.sh`. Use auto-unseal (cloud KMS) and no stored root token. The tofu Vault module is where that should be checked. I have not reviewed it for this record.

## Consequences

- A compromised egress-proxy can no longer write or delete any secret, and can read nothing outside `creds/` and `hosts/` (so no LLM keys or OAuth refresh records).
- A compromised oauth-broker can no longer read LLM keys or any credential under `creds/` (it can only overwrite or delete `creds/conn.*`). It can still read OAuth refresh records under `oauth/conn.*`, which it needs.
- A compromised egress-proxy can still read both `creds/user.*` and `creds/conn.*`, which it needs for injection.
- model-gateway keeps broad write access to users' secrets, because it is the write path for the settings UI. It is the service whose compromise still matters most.
- Three tokens to provision instead of one, in both Compose `.env` and Vault for Helm.

**Built since (slices 1 and 2):** the consequences above hold on Compose for the three services, which no longer hold the shared token. The shared token itself stays valid until `VAULT_REVOKE_SHARED_TOKEN=1` is set: `deploy/env-gen.sh` sets it when it creates a new `.env`, and on an existing install the operator must set it. On Helm they hold only after the operator has issued each token with its own policy (`infra/vault/helm-issue-tokens.sh`) and revoked the old ones; the chart does not enforce this.

## Not verified

- No policy above has been loaded into a real Vault. The `+` and `*` matching and the CAS-write capability (`update`) are from Vault's documented policy semantics, not from a test.
- The service-to-path table is from reading the code, not from a Vault audit log of a running stack.
- The tofu Vault module and how Helm tokens are issued today were not reviewed.
