# model-gateway

`@magnet/model-gateway` is the single internal gateway in front of all model providers (see the Model Gateway section of `docs/architecture/overview.md`). Currently it serves `GET /healthz` (port 4090) and a gRPC `platform.v1.ModelGateway` server (port 4102) backed by Anthropic. Budgets, metering and other providers are not implemented yet.

Commands: `pnpm --filter @magnet/model-gateway dev | test | lint | typecheck | build | start`.

## Setup

Store the Anthropic key in Vault (KV v2):

```sh
vault kv put secret/llm/anthropic api_key=sk-ant-...
```

The key is read via `GET $VAULT_ADDR/v1/secret/data/llm/anthropic` (header `X-Vault-Token`), cached for 5 minutes, and refetched when Anthropic returns 401. It is never logged.

## Environment

- `PORT` (4090): HTTP health port.
- `GRPC_PORT` (4102): gRPC port.
- `GRPC_TLS_CERT`, `GRPC_TLS_KEY`, `GRPC_TLS_CA`: mTLS material; all three or none (required in production).
- `VAULT_ADDR`, `VAULT_TOKEN`: Vault access; the gRPC server is disabled if either is unset.
- `ANTHROPIC_SECRET_PATH` (`secret/llm/anthropic`): KV v2 path including mount.
- `ANTHROPIC_MODEL_FRONTIER` (`claude-sonnet-4-5`): model for COORDINATOR.
- `ANTHROPIC_MODEL_CHEAP` (`claude-haiku-4-5`): model for TRIAGE.
- `LOG_LEVEL` (`info`): pino level.

Empty values are treated as unset.

## RPC contract

`platform.v1.ModelGateway/Generate(GenerateRequest) -> GenerateResponse`

- `user_id`, `agent_id`: ULIDs, else `InvalidArgument`.
- `task_class`: `COORDINATOR` → frontier model, `TRIAGE` → cheap model; `UNSPECIFIED` → `InvalidArgument`.
- `system`, `messages` (role `USER`/`ASSISTANT`, at least one), `max_tokens` (0 → 1024).
- Response: concatenated text blocks, `model` used, `input_tokens`, `output_tokens`.
- Retries up to 2 times on 429/5xx with exponential backoff (500 ms base); 401 refetches the key and retries once. Exhausted 429 → `ResourceExhausted`; other provider failures → `Unavailable`.
- Logs carry ids, model and token counts only, never prompt text or the key.
