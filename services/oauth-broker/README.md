# oauth-broker

The OAuth Broker holds the credentials behind user connections so that agents never see secrets; the Egress Proxy resolves credential handles from Vault. It serves `/healthz` over HTTP (default port 4220) and the `oauth.v1.ConnectionCredentials` gRPC service over mTLS (default port 4221).

## RPCs

Defined in `proto/oauth/v1/broker.proto`.

- `PutApiKey(user_id, connection_id, host, header, scheme, value)` stores an API key for the connection, replacing any stored one. The stored header value is `"<scheme> <value>"`, or `value` alone when `scheme` is empty.
- `DeleteCredential(user_id, connection_id)` removes the credential stored for the connection.

`user_id` and `connection_id` must be non-empty `[A-Za-z0-9_-]` (at most 128 bytes), so they cannot contain path separators or dots. `host` must be a bare host or `host:port`; `header` and `scheme` must be HTTP tokens; `value` must be non-empty and free of control characters. Invalid input returns `INVALID_ARGUMENT`; a Vault failure returns `UNAVAILABLE`.

## Caller

Only the Platform API is accepted: the peer certificate's SPIFFE id must be `spiffe://magnet.local/platform-api`. A missing certificate returns `UNAUTHENTICATED`; any other workload returns `PERMISSION_DENIED` (`caller_not_allowed`).

## Vault

Credentials live in Vault KV v2 at `secret/data/users/<user_id>/creds/conn.<connection_id>`, as `{header, value, host}`: the record the Egress Proxy reads for handle `conn.<connection_id>`, pinned to `host`. `PutApiKey` writes that path only; it never writes the `users/<user_id>/hosts/` index. `DeleteCredential` deletes `secret/metadata/users/<user_id>/creds/conn.<connection_id>`, which removes every version.

The API key is a secret: it is never logged, echoed in errors, or printed by `Debug`.

## Configuration

| Variable                                              | Meaning                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `PORT`                                                | Health HTTP port (default 4220).                                                                       |
| `GRPC_PORT`                                           | gRPC port (default 4221).                                                                              |
| `LOG_LEVEL`                                           | Log level (default `info`).                                                                            |
| `VAULT_ADDR`, `VAULT_TOKEN`                           | Vault address and token. When either is unset, the gRPC server is disabled and only `/healthz` runs.   |
| `OAUTH_TLS_CERT`, `OAUTH_TLS_KEY`, `OAUTH_TLS_BUNDLE` | PEM files of the service certificate, its key and the trust bundle. Required when Vault is configured. |
