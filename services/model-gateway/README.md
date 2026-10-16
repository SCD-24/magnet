# model-gateway

`@magnet/model-gateway` is the single internal gateway in front of all model providers (see the Model Gateway section of `docs/architecture/overview.md`). It serves `GET /healthz` (port 4090) and a gRPC `platform.v1.ModelGateway` server (port 4102) backed by Anthropic, OpenAI and OpenRouter. Budgets and metering are not implemented yet.

Commands: `pnpm --filter @magnet/model-gateway dev | test | lint | typecheck | build | start`.

## Setup

Store each provider key in Vault (KV v2); only the providers you use are needed:

```sh
vault kv put secret/llm/anthropic api_key=sk-ant-...
vault kv put secret/llm/openai api_key=sk-...
vault kv put secret/llm/openrouter api_key=sk-or-...
```

Each key is read via `GET $VAULT_ADDR/v1/secret/data/llm/<provider>` (header `X-Vault-Token`), cached for 5 minutes, and refetched when the provider returns 401. Keys are never logged.

## Providers and model selection

Providers: `anthropic`, `openai`, `openrouter`. Models are written `provider:model`, split on the first `:` (OpenRouter ids may contain `/` and `:`, e.g. `openrouter:meta-llama/llama-3.1-8b:free`).

- Task-class defaults: `MODEL_FRONTIER` (COORDINATOR) and `MODEL_CHEAP` (TRIAGE).
- Per-agent selection: a request may set `provider` and `model` together. The pair must be in `MODEL_ALLOWLIST` (or equal a class default), else `PermissionDenied` (`model not allowed`). Setting only one, or an unknown provider, is `InvalidArgument`. When both are empty, the task-class default is used.

## Environment

- `PORT` (4090): HTTP health port.
- `GRPC_PORT` (4102): gRPC port.
- `GRPC_TLS_CERT`, `GRPC_TLS_KEY`, `GRPC_TLS_CA`: mTLS material; all three or none (required in production).
- `VAULT_ADDR`, `VAULT_TOKEN`: Vault access; the gRPC server is disabled if either is unset.
- `ANTHROPIC_SECRET_PATH` (`secret/llm/anthropic`), `OPENAI_SECRET_PATH` (`secret/llm/openai`), `OPENROUTER_SECRET_PATH` (`secret/llm/openrouter`): KV v2 paths including mount.
- `OPENROUTER_BASE_URL` (`https://openrouter.ai/api/v1`).
- `MODEL_FRONTIER` (`anthropic:claude-sonnet-4-5`): default for COORDINATOR.
- `MODEL_CHEAP` (`anthropic:claude-haiku-4-5`): default for TRIAGE.
- `MODEL_ALLOWLIST` (empty): comma-separated `provider:model` pairs allowed for explicit selection; the two class defaults are always allowed.
- `ANTHROPIC_CACHE_TTL` (`5m`): `5m` or `1h` prompt-cache lifetime.
- `LOG_LEVEL` (`info`): pino level.

Empty values are treated as unset. The former per-provider model variables were replaced by `MODEL_FRONTIER` and `MODEL_CHEAP`.

## Prompt caching

The stable prefix is system instructions plus tools (tools are sorted by name and schema keys sorted, so ordering never breaks the cache). The volatile `context` field is rendered after the prefix and never cached.

- Anthropic: explicit `cache_control` on the system block (with `ttl: 1h` when `ANTHROPIC_CACHE_TTL=1h`), on the last tool when system is empty, and on the last block of the last message. At most 3 breakpoints.
- OpenAI: automatic prefix caching, steered by `prompt_cache_key` (a hash of provider, model, system and tools).
- OpenRouter: `session_id` (task id, else the prefix hash) for sticky routing; for `anthropic/*` and `google/*` models, explicit `cache_control` on the instructions and the last message.

Caches break when the instructions, tool set or schemas, or model change, when the cache TTL lapses, or when content before the breakpoint changes (including editing earlier messages).

## RPC contract

`platform.v1.ModelGateway/Generate(GenerateRequest) -> GenerateResponse`

- `user_id`, `agent_id`: ULIDs, else `InvalidArgument`.
- `task_class`: `COORDINATOR` → frontier default, `TRIAGE` → cheap default; `UNSPECIFIED` → `InvalidArgument` (unless an explicit model is given... no: task class is still validated only when no explicit model is set).
- `provider`, `model`: optional explicit selection, set together and allowlisted (see above).
- `context`: volatile per-task system context, placed after the cache breakpoint.
- `system`, `messages` (role `USER`/`ASSISTANT`, at least one), `max_tokens` (0 → 1024), `tools`.
- Response: concatenated text, `blocks`, `stop_reason`, `provider` and `model` used, `input_tokens` (total including cached), `output_tokens`, `cache_read_tokens`, `cache_write_tokens`.
- Retries up to 2 times on 429/5xx with exponential backoff (500 ms base); 401 refetches the key and retries once. Exhausted 429 → `ResourceExhausted`; other provider failures → `Unavailable`.
- Logs carry ids, provider, model and token counts only, never system, context, messages or keys.

`platform.v1.ModelGateway/ListModels(ListModelsRequest) -> ListModelsResponse`

- Read-only; lists the `provider`/`model` pairs a caller may pass to `Generate` (the source of truth for agent model pinning).
- Order: `MODEL_FRONTIER`, then `MODEL_CHEAP`, then `MODEL_ALLOWLIST` in configured order, without duplicates.
- `default_for`: `COORDINATOR` on the frontier default, `TRIAGE` on the cheap default (both when they are the same model); empty otherwise.
- `display_name`: currently always the model id.
- Models of a provider whose Vault secret is not found (KV v2 404 with an empty `errors` list, or no `api_key`) are omitted, with a warning logging only the provider name. Any other Vault error (sealed, unreachable, read slower than 5 s, permission denied, 5xx, a 404 for an unknown mount/route) fails ListModels with `Unavailable`.
