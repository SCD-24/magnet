# oauth-broker

The OAuth Broker holds the credentials behind user connections so that agents never see secrets; the Egress Proxy resolves credential handles from Vault. It serves `/healthz` over HTTP (default port 4220) and the `oauth.v1.ConnectionCredentials` and `oauth.v1.OAuthFlow` gRPC services over mTLS (default port 4221).

## RPCs

Defined in `proto/oauth/v1/broker.proto`.

- `PutApiKey(user_id, connection_id, host, header, scheme, value)` stores an API key for the connection, replacing any stored one. The stored header value is `"<scheme> <value>"`, or `value` alone when `scheme` is empty.
- `DeleteCredential(user_id, connection_id)` removes the credential stored for the connection.
- `StartAuthorization(user_id, connection_id, listed_id, write)` starts an OAuth authorization code flow with PKCE (S256) for the connection and returns `authorize_url`, the provider URL the user visits. It requests the listed connector's read scopes, plus its write scopes only when `write` is true. An unknown or unconfigured `listed_id` returns `FAILED_PRECONDITION` (`listed_connector_not_configured`).
- `CompleteAuthorization(user_id, state, code)` exchanges `code` with the PKCE verifier at the provider's token endpoint and stores the access token for the connection that started the flow. A failed exchange returns `FAILED_PRECONDITION` (`token_exchange_refused`), or `UNAVAILABLE` when the token endpoint cannot be reached. On success it returns `connection_id`, `listed_id` and `write` from the pending state. The access token and refresh record are stored first; only when `write` is true does it then call the registry's `ToolAdmin.SetConnectionWriteEnabled` once. A registry failure is returned (the call fails and the connection stays read-only); `write` false never calls it.
- `Revoke(user_id, connection_id)` deletes the connection's refresh record and then its credential from Vault, then sets the connection to `revoked` in the tool registry (`ToolAdmin.SetConnectionStatus`). When the registry call fails after the deletion, Revoke returns the registry's status code with `connection_status_not_set`; calling Revoke again is safe and sets the status again. The tokens are not revoked at the provider.

`state` is 32 bytes from the OS CSPRNG, base64url encoded. It is single-use, bound to the `user_id` and `connection_id` that started the flow, and valid for 10 minutes. A `state` that is unknown, already presented, expired, or presented for another user returns `FAILED_PRECONDITION` (`state_invalid_or_expired`); presenting it consumes it either way. Pending authorizations are held in memory, so a broker restart cancels them.

`user_id` and `connection_id` must be non-empty `[A-Za-z0-9_-]` (at most 128 bytes), so they cannot contain path separators or dots. `host` must be a bare host or `host:port`; `header` and `scheme` must be HTTP tokens; `value` must be non-empty and free of control characters. Invalid input returns `INVALID_ARGUMENT`; a Vault failure returns `UNAVAILABLE`.

## Caller

Only the Platform API is accepted: the peer certificate's SPIFFE id must be `spiffe://magnet.local/platform-api`. A missing certificate returns `UNAUTHENTICATED`; any other workload returns `PERMISSION_DENIED` (`caller_not_allowed`).

## Vault

Credentials live in Vault KV v2 at `secret/data/users/<user_id>/creds/conn.<connection_id>`, as `{header, value, host}`: the record the Egress Proxy reads for handle `conn.<connection_id>`, pinned to `host`. `PutApiKey` writes that path only; it never writes the `users/<user_id>/hosts/` index. `DeleteCredential` deletes `secret/metadata/users/<user_id>/creds/conn.<connection_id>`, which removes every version.

`CompleteAuthorization` writes the same path with `{header: "Authorization", value: "Bearer <access_token>", host}`, where `host` is the host of the listed connector's `endpoint`. It never writes the `users/<user_id>/hosts/` index. When the provider returns a refresh token, it also writes `secret/data/users/<user_id>/oauth/conn.<connection_id>` with `{listed_id, refresh_token, expires_at}`, where `expires_at` is the access token's expiry in Unix seconds, or `null` when the provider gave no `expires_in` (such a token is never refreshed). When the provider returns no refresh token, it deletes any refresh record of the connection. Refresh records live outside `creds/` and `hosts/`, so the Egress Proxy never reads them.

The API key, access token, refresh token, authorization code, PKCE verifier and client secret are secrets: they are never logged, echoed in errors, or printed by `Debug`.

## Token refresh

Every minute the broker lists the refresh records (`secret/metadata/users/` and each `secret/metadata/users/<user_id>/oauth/`, with KV v2 `LIST`) and refreshes each access token that expires within 5 minutes, with `grant_type=refresh_token` at the listed connector's token endpoint. On success it rewrites `creds/conn.<connection_id>` with the new access token, pinned to the same host, and stores the new expiry and any rotated refresh token. An HTTP 400 answer with error `invalid_grant`, or an HTTP 200 answer whose JSON error is `invalid_grant` or `bad_refresh_token` (GitHub answers a bad refresh token with HTTP 200), sets the connection to `needs_reconnect` in the tool registry and deletes its refresh record. Network errors, 5xx and other answers, and listed connectors without a client registration are retried on the next pass.

A refresh writes with KV v2 check-and-set (`options.cas`), so a `Revoke` or a new `CompleteAuthorization` during a refresh wins over the refreshed token:

1. The pass reads each refresh record with its KV version.
2. After the token endpoint answers, the refresh token (rotated or not) is written back with the old expiry and `cas=<version>`. When Vault rejects it, the record changed or was deleted since the pass read it, and the refreshed token is dropped without writing the credential.
3. Only then is `creds/conn.<connection_id>` written, then the new expiry with `cas=<version + 1>`. When the credential write fails, the record keeps the old expiry and the next pass retries with the refresh token the provider now accepts.
4. When that last write does not land, the broker reads the record again. If it is gone (a `Revoke`), the credential just written is deleted again. If it is there, a new authorization wrote it, and its credential is kept.

`Revoke` deletes the refresh record before the credential. So if the last check-and-set write landed, any `Revoke` deleted the record after the credential was written, and its credential delete removes the refreshed token.

**Operator note:** the broker's Vault token needs `list` on `secret/metadata/users/*` for the refresh pass, besides `create`, `update` and `read` on `secret/data/users/*` and `delete` on `secret/metadata/users/*`. No file in this repository defines that policy.

**Operator note (Helm):** the Vault key `magnet/oauth-broker/github` with field `client_secret` must exist before the broker starts. The chart injects `OAUTH_CLIENT_SECRET_GITHUB` through a non-optional `secretKeyRef` from the ExternalSecret, so a missing key keeps the broker pod from starting. Under Helm `OAUTH_CONNECTORS_DIR` is `/var/run/magnet/connectors`, mounted from a ConfigMap built from `deploy/helm/magnet/files/listed-connectors/*.json`, and each copy there must equal `services/tool-mcp-registry/connectors/*.json` whenever a listed connector is added or changed.

## Accepted limits

- Tokens are not revoked at the provider. `Revoke` only deletes them from Vault; a token stays valid at the provider until it expires or the user revokes the app there.
- Each refresh pass, every minute, lists every user in Vault (`secret/metadata/users/`) and then each user's `oauth/` folder, so its Vault calls grow with the number of users.
- A new `CompleteAuthorization` whose credential write falls between a refresh's first check-and-set write and its credential write can leave the refreshed (older) access token in `creds/` while the refresh record holds the new grant. The next refresh, once the access token is due, writes the new grant's token.
- `Revoke` deletes the record's metadata, so a record created again restarts at version 1. A `Revoke` and a new `CompleteAuthorization` that both finish during one refresh of a version-1 record are not detected.

## OAuth providers

The broker reads listed connectors from the JSON files in `OAUTH_CONNECTORS_DIR`, in the format of `services/tool-mcp-registry/connectors/`. A file whose `auth.type` is `oauth2` gives the authorization URL, token URL, read and write scopes, and, through `endpoint`, the host the token is pinned to. All of these URLs must be `https`. A listed connector can sign in only when its app registration is set as `OAUTH_CLIENT_ID_<ID>` and `OAUTH_CLIENT_SECRET_<ID>`, where `<ID>` is the listed id in upper case with `-` replaced by `_` (for GitHub: `OAUTH_CLIENT_ID_GITHUB`, `OAUTH_CLIENT_SECRET_GITHUB`). A blank value counts as unset, so a connector with a blank id or secret registers no provider.

## Configuration

| Variable                                              | Default / required                                               | Meaning                                                                                                                                                                                                                |
| ----------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                | Optional, default `4220`.                                        | Health HTTP port.                                                                                                                                                                                                      |
| `GRPC_PORT`                                           | Optional, default `4221`.                                        | gRPC port.                                                                                                                                                                                                             |
| `LOG_LEVEL`                                           | Optional, default `info`.                                        | Log level.                                                                                                                                                                                                             |
| `RUST_LOG`                                            | Optional, unset by default.                                      | Tracing filter read by `service-kit`. When set, it overrides `LOG_LEVEL`.                                                                                                                                              |
| `VAULT_CACERT`                                        | Optional, unset by default.                                      | PEM file of the CA that signed Vault's certificate; the Vault client then trusts only that file. A set but invalid file disables the gRPC server (fails closed). Compose uses it with `VAULT_ADDR=https://vault:8210`. |
| `VAULT_ADDR`, `VAULT_TOKEN`                           | Optional, unset by default. Both are needed for the gRPC server. | Vault address and token. When either is unset, the gRPC server is disabled and only `/healthz` runs.                                                                                                                   |
| `OAUTH_TLS_CERT`, `OAUTH_TLS_KEY`, `OAUTH_TLS_BUNDLE` | Required when Vault is configured.                               | PEM files of the service certificate, its key and the trust bundle. They also form the client identity for the tool registry.                                                                                          |
| `OAUTH_REDIRECT_URI`                                  | Optional, unset by default.                                      | Redirect URI registered with every provider. When it or `OAUTH_CONNECTORS_DIR` is unset, `OAuthFlow` is not served.                                                                                                    |
| `TOOL_REGISTRY_URL`                                   | Optional, unset by default.                                      | `https` gRPC URL of the tool registry; its host is the TLS server name. When unset, `OAuthFlow` and token refresh are off.                                                                                             |
| `OAUTH_CONNECTORS_DIR`                                | Optional, unset by default.                                      | Directory of listed-connector JSON files, in the format of `services/tool-mcp-registry/connectors/`. A missing directory stops the broker at startup.                                                                  |
| `OAUTH_CLIENT_ID_<ID>`, `OAUTH_CLIENT_SECRET_<ID>`    | Optional, unset by default. Both are needed to sign in.          | App registration of listed connector `<ID>`. A connector without both cannot sign in. An empty value counts as unset.                                                                                                  |
