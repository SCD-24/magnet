# event-ingestion

`@magnet/event-ingestion` (Event Ingestion API) is the write-only entry point that turns inbound user messages, connector webhooks and system signals into durable events on the Event Log: webhooks pass per-source signature verification, only verified identities of the owning user are recorded as instructions (trust=user), everything else is untrusted content, and it serves no reads (see the Event Ingestion API section of `docs/architecture/overview.md`). Serves `GET /healthz` and `POST /v1/messages` on port 4010. Commands: `pnpm --filter @magnet/event-ingestion dev | test | lint | typecheck | build | start`.

## POST /v1/messages

Authenticated with `Authorization: Bearer <OIDC access token>`. The token subject is resolved to a user via agent-registry `UserDirectory.ResolveUser`.

Request (JSON, max 64 KiB): `{ "threadId": "<ULID>", "text": "<1..8000 chars>", "targetAgentId": "<ULID>" (optional) }`.

Response `202`: `{ "eventId": "<ULID>" }`. One `message.received` event (source `web-app`, trust `user`) is appended with payload `{ threadId, text, targetAgentId?, mentions }`; `mentions` are the distinct `@name` tokens of the text (max 10).

| Status | Body                                                               |
| ------ | ------------------------------------------------------------------ |
| 400    | `{ error: 'invalid_body', fields }` or `{ error: 'invalid_json' }` |
| 401    | `{ error: 'unauthorized' }`                                        |
| 403    | `{ error: 'user_not_provisioned' }`                                |
| 404    | `{ error: 'not_found' }` (any other route)                         |
| 413    | `{ error: 'payload_too_large' }`                                   |

CORS: only `WEB_ORIGIN` is allowed; `OPTIONS` preflight answers `204`.

Logs carry eventId/userId/threadId only, never message text or tokens.

## Configuration

| Variable        | Default | Notes                                    |
| --------------- | ------- | ---------------------------------------- |
| `PORT`          | 4010    | HTTP port                                |
| `LOG_LEVEL`     | info    |                                          |
| `DATABASE_URL`  | –       | Postgres (role `magnet_event_ingestion`) |
| `OIDC_ISSUER`   | –       | expected token issuer                    |
| `OIDC_AUDIENCE` | –       | expected token audience                  |
| `REGISTRY_URL`  | –       | agent-registry gRPC base URL             |
| `WEB_ORIGIN`    | –       | allowed CORS origin                      |

All of the last five are optional in dev/test (only `/healthz` is served, other routes 404) and required when `NODE_ENV=production`.
