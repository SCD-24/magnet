# platform-api

`@magnet/platform-api` is the authenticated read/write API for the web and mobile apps: task board, memory, agent CRUD and deploys, registrations, approval decisions and artifact URLs, with every query scoped to the caller's user_id (see the Platform API section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4000 plus the routes below. Commands: `pnpm --filter @magnet/platform-api dev | test | lint | typecheck | build | start`.

## Config

| Variable                                                       | Notes                                                                                                                                                                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                         | default 4000                                                                                                                                                                                                                |
| `LOG_LEVEL`                                                    | default `info`                                                                                                                                                                                                              |
| `DATABASE_URL`                                                 | Postgres URL (dev login role `magnet_platform_api`)                                                                                                                                                                         |
| `OIDC_ISSUER`, `OIDC_AUDIENCE`                                 | bearer-token verification                                                                                                                                                                                                   |
| `REGISTRY_URL`                                                 | agent-registry gRPC base URL (`UserDirectory`, `Agents`)                                                                                                                                                                    |
| `WEB_ORIGIN`                                                   | the single CORS-allowed origin                                                                                                                                                                                              |
| `GUARD_URL`, `GUARD_TLS_CERT`, `GUARD_TLS_KEY`, `GUARD_TLS_CA` | policy-guard gRPC base URL and mTLS files; set all four or none (required in production). The client cert's SAN must be `spiffe://magnet.local/platform-api` - the guard refuses any other workload for approval decisions. |
| `REGISTRY_MTLS_URL`                                            | optional; registry mTLS gRPC URL for `ChannelLinks`, using the `GUARD_TLS_*` workload cert (requires the guard settings). Unset → channel routes answer 503 `channels_unavailable`.                                         |
| `MODEL_GATEWAY_URL`                                            | optional; model-gateway gRPC base URL (`ModelGateway`, h2c on port 4102 by default; mTLS from `GUARD_TLS_*` only for an `https://` URL, which is required in production). Unset or empty → `GET /v1/models` answers 503.    |

`REGISTRY_MTLS_URL` also enables the `AgentAdmin` client for `PUT /v1/agents/:id/model`; leaving it unset answers that route 503 `agent_admin_unavailable`.

The last five are optional in dev/test (when any is unset only `/healthz` is served, with a warning) and required when `NODE_ENV=production`.

## HTTP routes

Every `/v1` route needs `Authorization: Bearer <token>` (otherwise `401 {code:'unauthorized', message}`); every error body is `{code, message}` (contract amendment 2); the caller is resolved with `UserDirectory.EnsureUser`. Unknown paths return 404.

- `GET /v1/me` → `{userId, username, defaultAgentId|null, modelProvidersReady}`; `modelProvidersReady` is `true` when any provider connection is `active`, `false` when none is, and `null` when the gateway client is absent or the call fails (never fails `/v1/me`).
- `GET /v1/agents?pageToken&limit` → `{agents:[Agent], nextPageToken}` (limit default 50, max 100; bad limit → 400 `{code:'invalid_limit', message}`). `Agent` = `{id, handle, status, modelClass, version:number|null, model_provider:string|null, model_id:string|null}`.
- `GET /v1/agents/:id` → `Agent`. Errors, all `{code, message}`: 400 `invalid_id`, 404 `not_found`, 502 `registry_unavailable`.
- `PUT /v1/agents/:id/model` body `{provider, model, expected_version}` per `@magnet/api-contract` `SetAgentModelRequest`, whose limits come from the contract (`model` max 256 characters, `expected_version` >= 1; the server only adds the int32 cap, so `expected_version` is 1..2147483647; strict: unknown, camelCase or legacy `model_provider`/`model_id` keys → 400 `invalid_body`) → 200 `Agent` (a no-op re-save is also 200). Both `provider` (`anthropic|openai|openrouter`) and `model` (max 256 characters) empty unpins the model. There is no acknowledge flag. The registry's eval gate needs a passed eval for the new definition version, which cannot exist yet, so today every actual model change returns 422 `eval_required` (or `eval_failed`) and nothing is saved; only a no-op re-save returns 200.
  - Errors, all `{code, message}`: 400 `invalid_body`/`invalid_id`/`model_incomplete`/`unknown_provider`/`invalid_argument`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `version_conflict` (stale `expected_version` only; body also carries the current `agent`), 422 `eval_required`/`eval_failed`/`no_active_definition`/`precondition_failed`, 502 `registry_unavailable`, 502 `agent_read_failed` (the save was applied but re-reading the agent failed; re-read with `GET /v1/agents/:id`; its body is the contract fixture `set-model.502-read-failed.json`, schema `AgentReadFailedBody`), 503 `agent_admin_unavailable`. An oversize body (over 4 KiB) is rejected by the shared HTTP layer with 413 `{code:'payload_too_large', message}`.
- `GET /v1/models` → `{models:[{provider,model,display_name,default_for:("COORDINATOR"|"TRIAGE")[]}]}` (snake_case, enum order, per issue #5 amendment 2) from model-gateway `ListModels`. 503 `{code,message}` when the gateway is unconfigured or reports Unavailable, 502 `{code:'bad_gateway',message}` for any other error, 401 without a bearer token.
- Model providers (bring-your-own LLM credentials; model-gateway `ProviderConnections`, same `MODEL_GATEWAY_URL`; the user id is always the authenticated caller). Providers are `anthropic|openai|openrouter`; bodies max 8 KiB; secrets are never logged or returned.
  - `GET /v1/model-providers` → `{providers:[{provider, connected, authKind|null, keyHint|null, status|null, connectedAt|null, subscriptionAvailable}]}` always for the three providers in that order (`subscriptionAvailable` is always false for `openrouter`).
  - `PUT /v1/model-providers/:provider/api-key` `{apiKey}` → the provider row
  - `POST /v1/model-providers/:provider/subscription/start` → `{authorizeUrl}`
  - `POST /v1/model-providers/:provider/subscription/complete` `{code}` → the provider row
  - `DELETE /v1/model-providers/:provider` → 204
  - Errors `{code, message}`: 400 `invalid_provider`/`invalid_body`, 400 gateway InvalidArgument (code is the gateway message, e.g. `invalid_api_key`), 409 gateway FailedPrecondition (`subscription_unavailable`/`link_expired`/`provider_not_connected`), 503 `unavailable` (gateway unconfigured or Unavailable), 502 `bad_gateway` (PermissionDenied or other).
- `GET /v1/threads/:threadId/events?after&limit` → `{events, nextAfter}`; `threadId` and `after` must be ULIDs (else 400); limit default 50, max 200; `nextAfter` is the last id when the page is full, else null. Rows are RLS-scoped to the caller.
- `GET /v1/approvals?status&threadId&after&limit` → `{approvals:[{id,taskId,agentId,threadId,action:{toolRef,destination,arguments},riskClass,actionHash,status,expiresAt,decidedAt}], nextAfter}`; status defaults to `pending`; RLS-scoped to the caller.
- `GET /v1/agents/:id/approvals?status&pageToken&limit` → `{approvals:[{id,taskId,agentId,action:{toolRef,destination,arguments},riskClass,actionHash,status,expiresAt,decidedAt}], nextPageToken}`; `status` is optional (`pending|approved|denied|expired|consumed`; absent = all), `pageToken` an optional ULID from the previous page, `limit` default 50, max 200; oldest first; `nextPageToken` is null on the last page; timestamps are ISO-8601 strings. Forwarded to policy-guard `ListAgentApprovals` with the caller's bearer token (the guard derives the tenant and RLS-scopes the rows). Errors: 400 `invalid_agent_id`/`invalid_status`/`invalid_page_token`/`invalid_limit`, 401, 403, 404, 502 `guard_unavailable`.
- `POST /v1/approvals/:id/decision` body `{approve, actionHash, alwaysAllow?}` (max 4 KiB) → `{approved, ruleId, ruleError?}`. Forwarded to policy-guard `DecideApproval` (and `ConvertApprovalToRule` when `alwaysAllow`) with the caller's bearer token; the guard verifies it. Errors: 401, 403 `forbidden`, 403 `step_up_required`, 404, 400, 409 `approval_expired`/`already_decided`/`action_hash_mismatch`, 502 `guard_unavailable`.
- Channel links (registry `ChannelLinks`; 503 `channels_unavailable` when not configured). Codes are 8 Crockford base32 chars (case, spaces and dashes ignored); ids are ULIDs.
  - `GET /v1/channel-identities?pageToken&pageSize` → `{identities:[{id,kind,display,address,isDefaultNotify,createdAt}], nextPageToken}` (pageSize default 50, max 100)
  - `POST /v1/channel-links/preview` `{code}` → `{kind,display,address}`
  - `POST /v1/channel-links/confirm` `{code}` → `{identity}`; needs a token with `acr` `stepup`, else `401 {code:'step_up_required', message}`
  - `DELETE /v1/channel-identities/:id`, `POST /v1/channel-identities/:id/default` → `{ok:true}`
  - `GET|PUT /v1/agents/:id/notification-prefs` body/response `{quietStartMin|null, quietEndMin|null, timezone (IANA), batchWindowSecs (60..86400)}`; quiet bounds are integers 0..1439, both or neither; invalid → `400 {code:'invalid_prefs', message, fields}`
  - Registry errors: NotFound → 404, `already_linked` → 409, `code_expired` → 409, InvalidArgument → 400, ResourceExhausted → 429, other → 502 `registry_unavailable`.

## WebSocket `/v1/stream`

1. Client connects, then must send `{"type":"auth","token":"<access token>"}` within 5 s.
2. Server replies `{"type":"ready"}`.
3. For each new `event_log.event` owned by the user the server sends `{"type":"event","event":{id,agent_id,task_id,type,payload,occurred_at,source,trust}}`.

Close code `4401` means authentication failed or timed out. The server pings every 30 s and terminates sockets that do not pong. Events are learned via one `LISTEN event_log` connection per process, reconnected with capped exponential backoff.
