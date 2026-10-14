# model-gateway

`@magnet/model-gateway` is the single internal gateway in front of all model providers (Anthropic, OpenAI, and self-hosted open-weight models via vLLM): it routes by task class, and owns prompt caching, retries, rate limits, per-user and per-agent token budgets and cost metering (see the Model Gateway section of `docs/architecture/overview.md`). Currently a stub serving `GET /healthz` on port 4090. Commands: `pnpm --filter @magnet/model-gateway dev | test | lint | typecheck | build | start`.
