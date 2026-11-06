# event-ingestion

`@magnet/event-ingestion` (Event Ingestion API) is the write-only entry point that turns inbound user messages, connector webhooks and system signals into durable events on the Event Log: webhooks pass per-source signature verification, only verified identities of the owning user are recorded as instructions (trust=user), everything else is untrusted content, and it serves no reads (see the Event Ingestion API section of `docs/architecture/overview.md`). Serves `GET /healthz` and `POST /v1/messages` on port 4010. Commands: `pnpm --filter @magnet/event-ingestion dev | test | lint | typecheck | build | start`.

## POST /v1/messages

Authenticated with `Authorization: Bearer <OIDC access token>`. The token subject is resolved to a user via agent-registry `UserDirectory.ResolveUser`.

Request (JSON, max 64 KiB): `{ "threadId": "<ULID>", "text": "<1..8000 chars>", "targetAgentId": "<ULID>" (optional) }`.

Optional `attachments`: up to 10 pinned references `{ "path": "uploads/...", "version": <int>, "sha256": "<64 hex>", "name", "mediaType", "size" }` to files in shared storage. With attachments, `text` may be empty; a message with neither text nor attachments is refused (`400 invalid_body`). Ingestion validates reference shape only (no grant on `shared_file`); ownership is enforced when the file is read under the user's RLS. The 64 KiB body cap still applies. Event payloads are append-only, so attachment names stored in a `message.received` payload cannot be removed later.

Response `202`: `{ "eventId": "<ULID>" }`. One `message.received` event (source `web-app`, trust `user`) is appended with payload `{ threadId, text, targetAgentId?, attachments?, mentions }`; `mentions` are the distinct `@name` tokens of the text (max 10).

| Status | Body                                                                               |
| ------ | ---------------------------------------------------------------------------------- |
| 400    | `{ code: 'invalid_body', message, fields }` or `{ code: 'invalid_json', message }` |
| 401    | `{ code: 'unauthorized', message }`                                                |
| 403    | `{ code: 'user_not_provisioned', message }`                                        |
| 404    | `{ code: 'not_found', message }` (any other route)                                 |
| 413    | `{ code: 'payload_too_large', message }`                                           |

CORS: only `WEB_ORIGIN` is allowed; `OPTIONS` preflight answers `204`.

Logs carry eventId/userId/threadId only, never message text or tokens.

## POST /v1/channel-messages

Served on a separate mTLS listener (`CHANNEL_PORT`, default 4011); only started when `CHANNEL_TLS_CERT`, `CHANNEL_TLS_KEY` and `CHANNEL_TLS_CA` are all set. Compose sets all three (and `CHANNEL_PORT=4011`) on the workload; the port is not published to the host. The only permitted caller is the `channel-gateway` (SPIFFE ID from the client certificate URI SAN); others get `403 { code: 'caller_not_allowed', message }`.

Request (JSON, max 64 KiB): `{ "userId": "<ULID>", "threadId": "<ULID>", "text": "<1..8000 chars>", "channel": { "kind": "slack|teams|email|sms", "conversationRef", "externalUserId" } }`.

Response `202`: `{ "eventId": "<ULID>" }`. One `message.received` event (source = `channel.kind`, trust `user`) is appended with payload `{ threadId, text, mentions, channel }`. Errors: 400 (`invalid_body`/`invalid_json`), 403, 404 (other paths), 405 (wrong method), 413.

## Configuration

| Variable                                                  | Default | Notes                                                 |
| --------------------------------------------------------- | ------- | ----------------------------------------------------- |
| `PORT`                                                    | 4010    | HTTP port                                             |
| `LOG_LEVEL`                                               | info    |                                                       |
| `CHANNEL_PORT`                                            | 4011    | mTLS channel-messages port                            |
| `CHANNEL_TLS_CERT` / `CHANNEL_TLS_KEY` / `CHANNEL_TLS_CA` | –       | PEM file paths; all three enable the channel listener |
| `DATABASE_URL`                                            | –       | Postgres (role `magnet_event_ingestion`)              |
| `OIDC_ISSUER`                                             | –       | expected token issuer                                 |
| `OIDC_AUDIENCE`                                           | –       | expected token audience                               |
| `REGISTRY_URL`                                            | –       | agent-registry gRPC base URL                          |
| `WEB_ORIGIN`                                              | –       | allowed CORS origin                                   |

All of the last five are optional in dev/test (only `/healthz` is served, other routes 404) and required when `NODE_ENV=production`.
