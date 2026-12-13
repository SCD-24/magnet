# model-gateway

`@magnet/model-gateway` is the single internal gateway in front of all model providers (see the Model Gateway section of `docs/architecture/overview.md`). It serves `GET /healthz` (port 4090) and gRPC on port 4102: `platform.v1.ModelGateway` (Generate, ListModels, ResolveModel, RouteModel, ListDecisionModels), `platform.v1.Embeddings` (Embed) and `platform.v1.ProviderConnections`, backed by Anthropic, OpenAI and OpenRouter. Budgets and metering are not implemented yet.

Commands: `pnpm --filter @magnet/model-gateway dev | test | lint | typecheck | build | start`.

## Setup

Credentials are per user. There are no operator LLM keys and **no operator fallback**: a user without a connection gets `provider_not_connected`.

Vault KV v2 layout (provider is `anthropic`, `openai`, `openrouter` or `gemini`):

- `secret/users/<uid>/llm/<provider>`: one document per user and provider, holding an optional `apiKey` credential, an optional `subscription` credential and `authMode` (`api_key` or `subscription`). A record in the single-credential shape is also read: a key-only record reads as mode `api_key`, a subscription-only record as mode `subscription`. Saving the first credential sets the mode to its kind; saving the second kind keeps the mode. Writes use Vault KV v2 check-and-set with a bounded retry. DeleteConnection removes the whole document.
- `secret/users/<uid>/llm-pending/<provider>`: a pending subscription OAuth link (between `StartSubscriptionLink` and `CompleteSubscriptionLink`).

Users create connections through platform-api, which calls `ProviderConnections`. Nothing is seeded by hand.

Credential lookups are cached per replica: a stored credential for 5 minutes, and a "not connected" miss for 30 seconds (`NEGATIVE_CACHE_TTL_MS`), so a user with no key for a provider does not cost a Vault read on every call. Both kinds share one bounded cache. Vault errors and route 404s are never cached. `ListConnections`, `Generate` and `IntentJudge` trust a cached miss, so a provider the user has not connected costs no Vault read on those calls within `NEGATIVE_CACHE_TTL_MS`. `ResolveModel` and `ListModels` always re-read a missing credential. Every credential write goes through the store (saving an API key, completing or refreshing a subscription sign-in, changing the auth mode, deleting a connection), and each write drops that user and provider's cached credential or miss, also when the write fails, since Vault may still have applied it. A read that was in flight during a write never puts its answer in the cache. So a connect, sign-in, auth-mode change or disconnect is seen by the next call on this replica. A Vault outage or route 404 fails `Unavailable` once a provider's cached miss has expired; until then only a provider that was read as not connected within the last `NEGATIVE_CACHE_TTL_MS` (30 seconds) is reported not connected during the outage, and a stored credential is served from cache even while Vault is down. A credential written to Vault outside this process is seen when the cached entry expires. Nothing invalidates the cache across replicas, so model-gateway must run a single replica: a second replica could keep using a deleted or replaced key for up to 5 minutes, or miss a new connection for up to `NEGATIVE_CACHE_TTL_MS`. `infra/model-gateway-replicas.test.ts` fails if any Helm values file or the generated Compose file sets more than one. A request that pins a provider and model reads only that provider's credential; class-default requests and `ListModels` still read every provider.

### Required Vault policy

Compose gives model-gateway its own token, `VAULT_MODEL_GATEWAY_TOKEN`, with the policy in `infra/vault/policies/model-gateway.hcl` (ADR 0002). That policy grants no `list`: model-gateway makes no LIST call. The list below is the older, broader description.

The `VAULT_TOKEN` used by model-gateway needs create, read, update and delete on:

- `secret/data/users/*/llm*`
- `secret/metadata/users/*/llm*`
- `secret/data/users/*/creds/web-search`: create, read, update and delete (the data read is only needed for the key hint).
- `secret/metadata/users/*/creds/web-search`: read, delete and list.
- `secret/data/users/*/creds/user.*` and `secret/data/users/*/hosts/*`: create, read, update and delete (user secrets written by `UserSecrets`).
- `secret/metadata/users/*/creds/user.*` and `secret/metadata/users/*/hosts/*`: delete.

This policy is operator-provisioned; it is not managed in `infra/tofu`.

### Subscription sign-in

Signing in with a subscription (Claude Pro/Max, ChatGPT Plus/Pro) uses the vendors' own OAuth clients. This may breach the vendors' terms of service and may stop working without notice.

Availability per provider:

- Claude subscription: only when `CLAUDE_SUBSCRIPTION_AVAILABLE` is `true` or `1` and `ANTHROPIC_OAUTH_CLIENT_ID` is set. The flag covers Anthropic only.
- ChatGPT subscription: only when `OPENAI_OAUTH_CLIENT_ID` is set.

When the flag is off (anthropic):

- anthropic is not in `subscription_providers`.
- StartSubscriptionLink, CompleteSubscriptionLink and refresh refuse with `subscription_unavailable`.
- A stored Claude subscription is never used or refreshed for Generate, model listing or IntentJudge. The user's API key is used if one is stored; otherwise the provider reads as not connected.
- Stored subscription data is not deleted.
- ListConnections hides the Anthropic subscription part.

Credential per call follows the user's `authMode`:

- `api_key`: the API key.
- `subscription`: the subscription when it is usable. It falls back to the API key when the subscription is missing, needs re-authentication or is not available for the deployment. With no key, a subscription that needs re-authentication and an available subscription, calls answer `provider_needs_reauth`.

Requests authenticated with the subscription carry a fixed first system block, exactly `You are Magnet, an agent platform built on Claude.` API-key requests carry no such block.

## Providers and model selection

Providers: `anthropic`, `openai`, `openrouter`, `gemini`. Gemini is API-key only (no subscription sign-in). Chat goes through Google's Interactions API (`POST {GEMINI_INTERACTIONS_BASE_URL}/v1beta/interactions`, `GEMINI_API=interactions`, the default) with `store: false`, so Google keeps no state and the full history is resent each turn; `GEMINI_API=openai_compat` switches chat back to Google's OpenAI-compatible endpoint (`GEMINI_BASE_URL`, default `https://generativelanguage.googleapis.com/v1beta/openai`; pinned to `generativelanguage.googleapis.com` over https, with no credentials, query or fragment; http only to a loopback stub, and only with `ALLOW_CUSTOM_PROVIDER_BASE_URLS`). The Interactions call pins `Api-Revision: 2026-05-20`, sends the user's key as `x-goog-api-key` only (never in a URL, body, log or error) and refuses redirects. Its origin must be `https://generativelanguage.googleapis.com` or a loopback address, checked at start and again before every request. Provider-sent values are bounded: token counts must be non-negative safe integers (anything else counts as 0) and are clamped to 10,000,000 per field; an error body is read for at most 8 KiB before it is cancelled; and one streamed reply may not exceed 64 MiB in total (past it the call fails with a fixed error and the download is cancelled). Thought signatures come back as `reasoning` blocks and are replayed only to the same provider, in order, as `thought` steps. Embeddings always use the OpenAI-compatible endpoint (`GEMINI_BASE_URL`, Bearer), because the Interactions API has no embeddings call. There is no deployment-level Gemini key. Models are written `provider:model`, split on the first `:` (OpenRouter ids may contain `/` and `:`).

- Task-class defaults: `MODEL_FRONTIER` (COORDINATOR) and `MODEL_CHEAP` (TRIAGE) are ordered comma lists of `provider:model`; the first entry whose provider the user has connected is used.
- Per-agent selection: a request may set `provider` and `model` together. The pair must be in a class default list, in `MODEL_ALLOWLIST`, or in the provider catalogue fetched with the user's own credential (see below), else `PermissionDenied` (`model not allowed`). When the catalogue cannot be read (cold cache and the provider list call failed) the pair is neither accepted nor refused: the call fails `Unavailable` (`model catalogue unavailable`); a stale cached catalogue is still used. Setting only one, or an unknown provider, is `InvalidArgument`.

### Provider catalogue

`ListModels` and explicit selection use each connected provider's real model list, fetched with the user's credential:

- Gemini: with the Interactions API, `GET {GEMINI_INTERACTIONS_BASE_URL}/v1beta/models` (`x-goog-api-key`, paged, redirects refused). Only `gemini-` chat models are kept (embedding, tts, image, live, robotics and Gemma ids are dropped) and the list gives context and output limits. Effort support is the documented `thinking_level` model ids (`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-3.x`); the gateway sends only `low`, `medium` or `high`. Prices for `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen` and `gemini-3.5-flash-lite` are static (standard tier); other Gemini models are unpriced. With `GEMINI_API=openai_compat` the list is `GET {GEMINI_BASE_URL}/models` (Bearer, never a query key) and effort support follows the 2.5-and-later id rule.
- OpenRouter: `GET {OPENROUTER_BASE_URL}/models` (Bearer). Only models that output text and support `tools` are kept; per-token prices are converted to USD per 1M tokens; `context_length` is passed through. Slug ids (`vendor/model:variant`) are kept as is.
- Anthropic: `GET {ANTHROPIC_BASE_URL}/v1/models` (`x-api-key`, or Bearer + `anthropic-beta: oauth-2025-04-20` for subscriptions), paged with `after_id` while `has_more`.
- OpenAI: `GET {OPENAI_BASE_URL}/v1/models` (Bearer); embedding, tts, whisper, dall-e, moderation, image, audio, realtime and transcribe ids are dropped. ChatGPT subscription credentials have no model-list endpoint, so only defaults/allowlist are served for them.

Results are cached per provider and a SHA-256 fingerprint of the credential (never the credential itself) for `MODEL_CATALOG_TTL_MS`, with one in-flight fetch per key. If a refresh fails (network, non-2xx, bad JSON) the last good list is served; with none, that provider contributes no catalogue models and `ListModelsResponse.degraded` is `true` (defaults and allowlist are still listed). Failures log only the provider and HTTP status. Prices: a live catalogue price (OpenRouter) wins; otherwise a direct `api_key` credential for Anthropic or OpenAI is priced from the static table in `src/static-pricing.ts` (fetched on `PRICES_AS_OF`), by exact model id or the id minus one dated suffix, with no provider call and no prior `ListModels`. Subscription credentials and unlisted models stay unpriced; OpenRouter is never statically priced. Order in `ListModels`: class defaults (tagged `default_for`), allowlist, then catalogue models, without duplicates; `context_length` and `pricing` are filled when the catalogue knows them (0 / unset otherwise). No egress allowlist for model-gateway exists in-repo; outbound access to `openrouter.ai`, `api.anthropic.com` and `api.openai.com` is required.

## Environment

- `PORT` (4090): HTTP health port.
- `GRPC_PORT` (4102): gRPC port.
- `GRPC_TLS_CERT`, `GRPC_TLS_KEY`, `GRPC_TLS_CA`: mTLS material; all three or none (required in production).
- `VAULT_ADDR`, `VAULT_TOKEN`: Vault access; the gRPC server is disabled if either is unset. For an `https://` Vault with a private CA, set Node's `NODE_EXTRA_CA_CERTS` to the CA file (Compose does, with `VAULT_ADDR=https://vault:8210`); `fetch` has no per-call CA, so that CA is trusted for every outbound call of the process.
- `CLAUDE_SUBSCRIPTION_AVAILABLE` (`false`): `true` or `1` turns on Claude subscription sign-in; any other value is off. See Subscription sign-in.
- `ANTHROPIC_OAUTH_CLIENT_ID`, `OPENAI_OAUTH_CLIENT_ID` (empty): subscription OAuth client ids; empty disables subscription for that provider.
- `ANTHROPIC_OAUTH_AUTHORIZE_URL` (`https://claude.ai/oauth/authorize`), `ANTHROPIC_OAUTH_TOKEN_URL` (`https://console.anthropic.com/v1/oauth/token`), `ANTHROPIC_OAUTH_REDIRECT_URI` (`https://console.anthropic.com/oauth/code/callback`).
- `OPENAI_OAUTH_AUTHORIZE_URL` (`https://auth.openai.com/oauth/authorize`), `OPENAI_OAUTH_TOKEN_URL` (`https://auth.openai.com/oauth/token`), `OPENAI_OAUTH_REDIRECT_URI` (`http://localhost:1455/auth/callback`).
- `CHATGPT_BASE_URL` (`https://chatgpt.com/backend-api`): backend used for ChatGPT subscription calls.
- `OPENROUTER_BASE_URL` (`https://openrouter.ai/api/v1`).
- `GEMINI_BASE_URL` (`https://generativelanguage.googleapis.com/v1beta/openai`): Gemini's OpenAI-compatible endpoint (chat with `GEMINI_API=openai_compat`, and embeddings). Pinned to `generativelanguage.googleapis.com` over https; a loopback stub also needs `ALLOW_CUSTOM_PROVIDER_BASE_URLS`, which does not allow any other host; see below. A bad value fails start without echoing it.
- `GEMINI_API` (`interactions`): Gemini chat API, `interactions` or `openai_compat`. Any other value fails start.
- `GEMINI_INTERACTIONS_BASE_URL` (`https://generativelanguage.googleapis.com`): Google API origin for the Interactions API and its model list. Only that origin is accepted; a loopback address (a dev or test stub) also needs `ALLOW_CUSTOM_PROVIDER_BASE_URLS`. A bad value fails start without echoing it.
- `ALLOW_CUSTOM_PROVIDER_BASE_URLS` (`false`): `true` or `1` is the explicit operator override for the provider base URL checks below; any other value is off. Leave it off in production unless you front a provider with your own gateway or proxy.
- `ANTHROPIC_BASE_URL` (`https://api.anthropic.com`), `OPENAI_BASE_URL` (`https://api.openai.com`): bases for the model catalogue fetch and for Generate / key verification (Anthropic SDK appends `/v1/messages`; OpenAI uses `{OPENAI_BASE_URL}/v1`). Trailing slashes are ignored.
  Base URL checks (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `OPENROUTER_BASE_URL`, `CHATGPT_BASE_URL`, `TYPESAFE_BASE_URL`, `GEMINI_BASE_URL`, `GEMINI_INTERACTIONS_BASE_URL`): a user's provider key is sent to these URLs, so by default each must be `https`, carry no credentials (`user:pw@`), query or fragment, and name a public host. Refused by default: `localhost`, loopback, private (10/8, 172.16/12, 192.168/16), link-local (169.254/16, the cloud metadata address), carrier-NAT and reserved IPv4 addresses, any IPv6 literal, and single-label or `.internal`/`.local`/`.svc` names. `GEMINI_BASE_URL` and `GEMINI_INTERACTIONS_BASE_URL` are further pinned to `generativelanguage.googleapis.com` (no other host, no port). With `ALLOW_CUSTOM_PROVIDER_BASE_URLS` on, any host is allowed for the other base URLs (a self-hosted gateway, a vLLM server, a test stub), still without credentials, query or fragment, and `http` only for a loopback, private or internal host; the two Gemini URLs stay pinned to Google (https) and only a loopback address (a test stub) may differ. The check reads the URL text only: it does not resolve DNS, so a public name that points at a private address is not caught; use egress controls for that. A refused value fails start with a message that names the variable and never echoes the value.
- `MODEL_CATALOG_TTL_MS` (`3600000`): catalogue cache lifetime.
- `MODEL_STREAM_IDLE_TIMEOUT_MS` (`120000`): abort a provider stream that sends no event for this long.
- `MODEL_FRONTIER` (`anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5,gemini:gemini-4-carbon`): ordered defaults for COORDINATOR. A provider the list does not name still gets its shipped default appended after the listed entries (`withProviderDefaults`).
- `MODEL_CHEAP` (`anthropic:claude-haiku-4-5,openai:gpt-5-mini,openrouter:anthropic/claude-haiku-4.5,gemini:gemini-3.5-flash-lite`): ordered defaults for TRIAGE. A provider the list does not name still gets its shipped default appended after the listed entries (`withProviderDefaults`).
- `MODEL_ALLOWLIST` (empty): comma-separated `provider:model` pairs allowed for explicit selection; class defaults are always allowed.
- `TYPESAFE_BASE_URL` (`https://api.typesafe.ai`): TypeSafe API base for the `typesafe` decider.
- `ROUTE_MAX_CONCURRENCY` (`8`): in-flight `RouteModel` decisions; a separate pool, and a full pool uses the complexity-hint rule instead of the decider.
- `ROUTE_DECISION_TIMEOUT_MS` (`3000`): a decision that takes longer is aborted and the complexity-hint rule applies.
- `INTENT_JUDGE_MAX_CONCURRENCY` (`8`): in-flight `IntentJudge.Judge` calls; a separate pool from `Generate`, and a full pool fails immediately with `ResourceExhausted`.
- `ANTHROPIC_CACHE_TTL` (`5m`): `5m` or `1h` prompt-cache lifetime of the conversation (last-message) breakpoint.
- `ANTHROPIC_CACHE_TTL_STABLE` (`1h`): `5m` or `1h` prompt-cache lifetime of the stable prefix and context breakpoints. When `ANTHROPIC_CACHE_TTL` is `1h`, the stable tier is `1h` too.
- `LOG_LEVEL` (`info`): pino level.

Empty values are treated as unset.

## Prompt caching

The stable prefix is tools plus system instructions (tools are sorted by name and schema keys sorted, so ordering never breaks the cache), followed by the `context` field, which holds the stable per-agent block. Requests use two cache lifetimes: the stable tier (`ANTHROPIC_CACHE_TTL_STABLE`, default 1h) keeps the prefix and context cached across tasks that are minutes apart; the conversation tier (`ANTHROPIC_CACHE_TTL`, default 5m) covers the changing conversation. Anthropic requires longer-lived breakpoints before shorter ones, so the stable tier is never shorter than the conversation tier.

- Anthropic: explicit `cache_control` on the system block (or the last tool when system is empty) and on the context block, both on the stable tier (`ttl: 1h` when it is `1h`), and on the last block of the last message on the conversation tier. At most 3 breakpoints of the 4 allowed.
- OpenAI: automatic prefix caching, steered by `prompt_cache_key` (a hash of provider, model, system and tools). No retention field is sent: the account default applies (24h for organisations without Zero Data Retention on models that support it).
- ChatGPT subscription: `instructions` hold system plus the context block; `prompt_cache_key` is the prefix hash; `store: false`.
- OpenRouter: `session_id` (task id, else the prefix hash) for sticky routing. For `anthropic/*` models, explicit `cache_control` on the instructions and the context on the stable tier, and on the last part of the last message on the conversation tier (an image part too). For `google/*` models, plain `cache_control` (no ttl) on the instructions and the last part of the last message; the context is not marked.

Caches break when the instructions, tool set or schemas, or model change, when the cache TTL lapses, or when content before the breakpoint changes.

## RPC contract

### platform.v1.ModelGateway

Callers are authorized by the mTLS peer SPIFFE ID (`MODEL_GATEWAY_CALLERS` in `src/callers.ts`), checked before request validation or any Vault access; any other peer gets `PermissionDenied` `caller_not_allowed`:

| RPC                  | Allowed caller (`spiffe://magnet.local/...`) |
| -------------------- | -------------------------------------------- |
| `Generate`           | `agent-worker`                               |
| `ListModels`         | `platform-api`                               |
| `ResolveModel`       | `platform-api`                               |
| `RouteModel`         | `agent-runtime`                              |
| `ListDecisionModels` | `platform-api`                               |
| `Embeddings.Embed`   | `memory-engine`                              |

Without a peer identity (plaintext gRPC) the check is denied unless `MAGNET_INSECURE_DEV_AUTH=1` is set (dev Compose and tests only); otherwise the server requires mTLS. agent-worker presents its client certificate via `MODEL_GATEWAY_TLS_CERT`/`KEY`/`CA`.

`Generate(GenerateRequest) -> GenerateResponse`

- `user_id`, `agent_id`: ULIDs, else `InvalidArgument`. `user_id` selects whose credentials are used.
- `task_class`: `COORDINATOR` → frontier list, `TRIAGE` → cheap list; validated when no explicit model is set.
- `provider`, `model`: optional explicit selection, set together and allowlisted.
- `context`, `system`, `messages` (role `USER`/`ASSISTANT`, at least one), `max_tokens` (0 → the model's published output limit, 8192 when unknown, capped at 65536), `tools`.
- Response: text, `blocks`, `stop_reason`, `provider` and `model` used, `input_tokens` (including cached), `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd_micros` and `pricing_known`.
- Cost: `cost_usd_micros` is the call cost in millionths of a USD, rounded half up. Uncached input is billed at the input rate, cache reads at the cache-read price (input rate if none), cache writes at the cache-write price (input rate if none; the static Anthropic table picks the 5m or 1h write price from `ANTHROPIC_CACHE_TTL`). The price is the live catalogue price if cached, else the static price for a direct `api_key` Anthropic/OpenAI credential (see Provider catalogue), with no extra provider call. For a subscription credential, an OpenRouter model not yet cached, or an unlisted model, `pricing_known` is false and the cost is 0 (the call still succeeds).
- Retries up to 4 times on 429/5xx or a dropped/timed-out connection (no HTTP status) with exponential backoff (500 ms base, 7.5 s in total, never shorter than the provider's `Retry-After`, capped at 20 s); overload, rate-limit and server errors reported mid-stream are retried the same way; a stream that sends nothing for `MODEL_STREAM_IDLE_TIMEOUT_MS` (default 2 min) is aborted and retried once on the same model (`MAX_STALL_RETRIES`, a budget separate from the 429/5xx one; Generate replies only after the whole stream, so the caller has received nothing yet), then fails over to the next model; 401 refreshes/refetches credentials and retries once. Exhausted 429 → `ResourceExhausted`; a provider 401 (after the one recovery) or 403 → `Unauthenticated` with a fixed message (`model provider rejected the credential`, no key material); a provider 400/413/422 (the request itself was refused, e.g. a prompt past the context window; never retried) → `InvalidArgument`; other provider failures → `Unavailable`. The `ResourceExhausted`, `InvalidArgument` and `Unavailable` messages end in the upstream status, e.g. `model provider unavailable (HTTP 529)` (a number only, never provider text). agent-worker does not retry an `InvalidArgument` step. The agent runtime records `Unauthenticated` as `task.failed` code `auth`.
- Failover: with no explicit pair, when the first class-list candidate fails with `Unavailable` (after its retries) and the list has another connected, usable entry on a different provider, `Generate` tries that one (at most one failover, two candidates in total) and sets `fallback_from` to the failed `provider:model` (empty otherwise). A warn log `{provider, model, fallbackTo}` is written. No failover for rejected credentials (401/403), `ResourceExhausted`, `InvalidArgument`, `PermissionDenied`, or an explicit provider/model pair.
- Logs carry ids, provider, model and token counts only, never system, context, messages or credentials.

### platform.v1.Embeddings

`Embed(EmbedRequest) -> EmbedResponse`, callable only by `memory-engine` (`MODEL_GATEWAY_CALLERS.embed`, same first-statement mTLS check as above).

Embeddings use the user's own provider connection for the requested `provider` and `model`, are never failed over to another model (vectors of two models are not comparable), and their cost is not part of an agent's spend.

- `user_id` must be a ULID, `provider` one of `anthropic`, `openai`, `openrouter`, `gemini`, `model` 1 to 200 characters, and `inputs` 1 to 64 texts of 1 to 8000 characters each; else `InvalidArgument`.
- No connection for the provider → `FailedPrecondition` `no_credentials`. A subscription credential, or a provider without an embeddings endpoint (`anthropic`) → `FailedPrecondition` `embeddings_unsupported`. OpenAI and OpenRouter api keys embed via `POST <base>/embeddings` on the same base URL as `Generate`.
- Response: one vector per input in input order, all of one length (`dimensions`), and `input_tokens`. An answer without exactly one vector per input, or with vectors of different lengths, fails `Unavailable`.
- Retries and error mapping as for `Generate` (401 recovery once, 429/5xx backoff, `Unauthenticated`, `ResourceExhausted`, `Unavailable`).
- Logs carry the user id, provider, model, input count, dimensions and input tokens only, never an input.

### guard.v1.IntentJudge

`Judge(JudgeRequest) -> JudgeResponse`, callable only by `policy-guard` (`MODEL_GATEWAY_CALLERS.judge`, same first-statement mTLS check as above).

- `user_id` must be a ULID (`InvalidArgument`). The judge runs on that user's own credentials, with the TRIAGE (cheap) list and the same failover as `Generate`. No usable provider → `FailedPrecondition` `no_model_connected`.
- The system prompt is fixed. `task_goal` is placed as the trusted intent only when `task_goal_trusted` is true; otherwise it appears inside an untrusted-data block labelled as a claimed goal. Justification, action summary, destination, tool ref and taint are always untrusted data, with `<`, `>` and `&` escaped.
- The verdict parser is strict: only a whole-output JSON object with `verdict` exactly `allow`, `ask` or `block` is accepted. Anything else yields `ASK` with reason `judge_unparseable`. `reason` is at most 200 characters.
- Concurrency: `INTENT_JUDGE_MAX_CONCURRENCY` pool, separate from `Generate`; full → `ResourceExhausted` at once. Provider errors map as for `Generate`.
- Logs carry ids, provider, model, verdict and token counts only, never prompt text, goal, justification or the model's reason.

`ListModels(ListModelsRequest) -> ListModelsResponse`

- Requires `user_id` (`InvalidArgument` if bad). Lists the `provider`/`model` pairs the user may pass to `Generate`, limited to providers the user has connected.
- Order: `MODEL_FRONTIER`, `MODEL_CHEAP`, then `MODEL_ALLOWLIST`, then the provider catalogue, without duplicates. `default_for` marks the class defaults; `display_name` is the catalogue name when known, else the model id. `degraded` is true when any provider's catalogue fetch failed with no cached list.
- Vault errors other than "not found" fail the call with `Unavailable`.

`ResolveModel(ResolveModelRequest) -> ResolveModelResponse`

- Reports the model `Generate` would use for `user_id`, `task_class`, and the optional `provider`/`model` pair (set together), without calling any provider.
- `source` is `MODEL_SOURCE_AGENT_OVERRIDE` for an explicit pair, `MODEL_SOURCE_CLASS_DEFAULT` otherwise (first connected `MODEL_FRONTIER` entry, `MODEL_CHEAP` for `TRIAGE`).
- `status` is `OK`, `PROVIDER_NOT_CONNECTED`, `PROVIDER_NEEDS_REAUTH` or `MODEL_NOT_ALLOWED`. Resolution failures are statuses, not errors, and an override is never swapped for a default: the requested `provider`/`model` are echoed back (empty for a class default that could not resolve).
- Bad `user_id`, unspecified `task_class` or a half-set pair → `InvalidArgument`; Vault errors fail the call with `Unavailable` (fail closed, like `Generate`); so does an override outside the defaults and allowlist whose provider catalogue could not be read (`model catalogue unavailable`), never reported as `MODEL_NOT_ALLOWED`.

`RouteModel(RouteModelRequest) -> RouteModelResponse`

- Picks the model a spawned agent runs on, from `tiers` (each a `name`, `provider` and `model`). Never calls a provider generate endpoint except through the chat decider.
- Parent pair: `parent_provider`/`parent_model` (set together), else the first connected entry of `task_class`'s default list.
- A tier is dropped when its provider is not connected and usable, or its model is not a class default, allowlisted or in the user's catalogue (the same check as an explicit `Generate` pair). Unless `allow_stronger`, a tier is also dropped when its input or output price per million tokens is above the parent's, or when its price or the parent's price is unknown.
- `decider` is `<source>:<model>`: `typesafe:<model>` (TypeSafe System One), `openrouter:<model>` (OpenRouter System One), or `chat:<provider>:<model>` / `<provider>:<model>` (a connected chat model). Each runs on the user's own credential. The decider sees the brief, the granted tool names and the hint as delimited untrusted data, and may only answer one of the surviving tier names.
- The decision runs in its own pool (`ROUTE_MAX_CONCURRENCY`) with a timeout (`ROUTE_DECISION_TIMEOUT_MS`). With no decider, a decider error, a timeout, a full pool or confidence under 0.5, the complexity-hint rule applies: `low` → tier `fast`, `medium` → `balanced`, `high` → `deep`. A decider that reports no confidence is accepted.
- The parent's pair is returned when no tier survives, or the rule's tier is absent or the hint is empty or unknown.
- `source` is `decision`, `rule` or `parent`; `tier` is the chosen tier's name (for `parent`, the name of a tier with the parent's pair, else empty). `confidence`, `decision_ms`, decision tokens, `decision_cost_usd_micros` and `decision_pricing_known` come from the decider whenever one answered, also when its answer was not used; otherwise they are 0/false (`decision_ms` is set whenever a decision ran).
- Bad `user_id`, a half-set parent pair, an unknown parent provider, a tier without name/provider/model, duplicate tier names, more than 255 tiers, a hint over 32 characters, a brief over 100000 characters or a malformed `decider` → `InvalidArgument`. Vault errors → `Unavailable`. No parent pair and no connected class default → `FailedPrecondition`.
- Logs carry ids, the chosen provider/model/tier, source, decider source, decision time and error kind only, never the brief or tool names.

`ListDecisionModels(ListDecisionModelsRequest) -> ListDecisionModelsResponse`

- Requires `user_id` (`InvalidArgument` if bad). Lists the models usable as `RouteModel.decider`, from sources the user has connected only, in the order `typesafe` (its `/v1/models`), `openrouter` (`~typesafe/jev-latest`), `chat` (connected class defaults and allowlist). `source` is the adapter name; `pricing` is unset.
- A source whose listing fails is left out and logged (source and error kind only).

### platform.v1.ProviderConnections

Callable by platform-api only (SPIFFE peer check); other peers are rejected.

- `ListConnections`: the user's connections per provider, with `has_api_key`, `has_subscription` and `auth_mode` (never secrets).
- `PutApiKey`: verifies the key with the provider, then stores it. A bad key → `InvalidArgument` `invalid_api_key`.
- `SetAuthMode(user_id, provider, auth_mode)`: sets which stored credential the provider uses (`api_key` or `subscription`). `FailedPrecondition` when the credential for that mode is not stored, or for `anthropic` with `subscription` when the subscription is not available.
- `StartSubscriptionLink`: begins OAuth (PKCE) for `anthropic` or `openai`, stores pending state under `llm-pending`, and returns the authorize URL.
- `CompleteSubscriptionLink`: exchanges the returned code for tokens and stores the connection under `llm`.
- `DeleteConnection`: removes the user's connection.

### platform.v1.UserSecrets

Callable by platform-api only (SPIFFE peer check, before validation or any Vault access). Vault holds each secret at `users/<uid>/creds/user.<name>` (`{header, value, host}`, or `{injections: [{in, name, value, secret}], host}` for scheme `headers`) and one host index per host at `users/<uid>/hosts/<host>`: `{routes, handle?}`. `routes` is a list of `{handle, prefixes, agents, unscoped_default, respect_existing_auth}` (empty `agents` means no agent: the egress proxy never selects the route, #45 W8; empty `prefixes` means the host default); `handle` is the handle of the route that lists no agent and no prefix, kept for older readers; the egress proxy reads an index with only a `handle` as one route that lists no agent, so it serves nobody. An empty route list removes the index. Postgres is the authority on which secrets exist; the gateway does not check whether a host already has a secret.

- `PutSecret`: validates, writes the record, then writes the host index from `routes` (the host's routes after this write).
- `DeleteSecret(user_id, name, routes)`: removes the record and rewrites the host index from `routes` (the host's remaining routes).
- `PutHostRoutes(user_id, host, routes)`: rewrites the host index only.

The three writes also carry `generation` (#45, #118) and end their Vault calls when the request's abort signal fires (the caller's deadline passed or its request closed) or when the write's own 8 s budget for all its Vault calls is spent, as well as on the 5 s deadline of each call, so a write stops before platform-api's 10 s deadline (#121). A write that ran out of time answers `DeadlineExceeded` (not `Unavailable`):

- The host index and the credential record (`creds/<handle>`) each keep the `generation` of their last write. A write whose generation is **below** the stored one is refused with `Aborted` (`a newer write exists for this host`) and changes nothing more: `PutSecret` checks the index before it stores the credential, `DeleteSecret` before it rewrites the index and removes the credential, and both the credential write and the index write are Vault check-and-set on the KV version, re-read and re-judged when they lose a race, so a late older value cannot replace a newer one (`Aborted` is `Unavailable`-like for the caller: platform-api answers it 502 `bad_gateway` and rolls the row back). An equal generation is accepted.
- platform-api takes the generation under the host's advisory lock from a Postgres sequence, `nextval('runtime.user_secret_generation_seq')` (migration 0333; 0331's per-host counter table is no longer read). A sequence is not undone when a transaction rolls back, so a generation handed to a write whose gateway call timed out is never handed out again, even when the database clock steps back as well (#127); the sequence is seeded a day above the clock and above every generation 0331 handed out, and stops at 2^53 - 1, the largest number the gateway takes, rather than going above it. Writers of one host get rising numbers. It never sends 0. **0 or absent skips the staleness check**, as before, for callers that predate the field and for repair by hand; such a write keeps the generation already stored (it never erases it), so a later stale write is still refused. A value above 2^53 is `InvalidArgument`.
- A stale `PutSecret` that had already created `creds/<handle>` and then finds the index newer (a newer `DeleteSecret` or `PutSecret` landed in between) removes that credential again, but only while the record is still the version and generation it wrote (a newer writer's value stays). A stale `DeleteSecret` is refused before it touches the index and again right before it removes the credential, so an older delete cannot remove a credential a newer put stored.
- Known limits, deliberate for now: (1) a write that landed in Vault and whose Postgres transaction then rolled back leaves the index ahead of the database until the next write of that host, which carries a higher generation (a sequence value, so also after a rollback and a clock step back) and replaces it; the 503 `secrets_timeout` answer says a retry is safe. After a timed-out create the credential and its host route can still land in Vault with no database row (the request's abort signal stops Vault calls that start after the deadline, but one already sent can land): it is replaced or un-routed by the next write of that host (the retry of the create, or any other secret change on it), which rewrites the host index from the database. platform-api deletes the credential again right after a create (or a value put on a pending secret) fails with an unknown outcome (a timeout, `Unavailable` such as one Vault call passing its own 5 s limit, or a bad gateway; not `InvalidArgument` or `AlreadyExists`), as a best effort with its own 3 s deadline and a newer generation; if that delete fails too, the entry stays until the next write of that host, and there is no reaper for it. (2) Vault's metadata delete has no check-and-set, so a newer `PutSecret` that lands between a stale request's last check and its removal of the credential is still lost (the newer put's own index write then succeeds, and its owner sees the secret missing and sets it again; nothing injects an older value). (3) An empty route list leaves a tombstone index `{routes: [], generation}` instead of removing the index (the egress proxy reads an index with no route and no handle as no route; one with a handle and no route still fails closed), so a write older than the removal cannot bring the route back. Only when there is no generation to keep (generation 0 and none stored) is the index removed. **Deploy the egress proxy before the gateway**: a proxy that predates #122 reads the tombstone as an error for that host (fails closed, nothing injected).
- `GetPublicValues(user_id, name) -> {values: [{name, value}]}`: the record's `secret: false` entries; empty for a single-header record. `NotFound` when there is no record. A `secret: true` value is never returned.

`PutSecret` schemes are `bearer`, `basic`, `header` and `headers`. `headers` takes `injections` (`header` and `value` are ignored, `username` must be empty): 2-4 entries, each with `location` `header`, a header name of at most 128 characters that is not blocked, and a non-empty value of at most 8192 characters without control characters; names are distinct ignoring case, at least one entry is `secret`, and a `secret` value has at least 8 characters. Other schemes take no `injections`.

Validation (`InvalidArgument`, nothing written): route handles are `user.<name>`; prefixes are canonical (`normalizePrefix` from `@magnet/api-contract` would not change or refuse them); agent ids are ULIDs; at most 8 prefixes per route; no two routes share a key (a prefix, or the default) while listing a common agent (`routingConflict`; routes that list no agent never clash). Logs carry ids, the handle, host and scheme only, never prefixes, agents or values.

### Error codes

- `FailedPrecondition` `provider_not_connected`: the user has no usable connection for the provider.
- `FailedPrecondition` `provider_needs_reauth`: the stored subscription can no longer be refreshed; the user must sign in again.
- `FailedPrecondition` `subscription_unavailable`: subscription sign-in is disabled (no OAuth client id, or `CLAUDE_SUBSCRIPTION_AVAILABLE` off for anthropic) or unsupported for the provider.
- `InvalidArgument`: bad `user_id` or request fields; `invalid_api_key` from `PutApiKey`.
- `PermissionDenied` `model not allowed`: explicit model not allowlisted and not in the user's healthy catalogue.
- `Unavailable` `model catalogue unavailable`: explicit model outside defaults and allowlist, and the provider catalogue could not be read.
