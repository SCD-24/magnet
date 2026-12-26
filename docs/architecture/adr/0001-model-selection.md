# ADR 0001: Model selection

- Status: accepted (Oct 17, 2026); updated Oct 18, 2026 with what #174–#177 built, and Dec 25, 2026: budgets (#216) and the effective model in the web app (#217) are built
- Tracks: #45 (decisions first made in #5, #16 and #20)
- Owner: Magnet Architect

## Context

The product goal is that every agent can run on a different model. Most of the machinery is already merged. This ADR records the decisions so they stay stable, and it names the few gaps that are left.

**What exists today (verified in the repo):**

| Piece | Where |
|---|---|
| Model catalogue `ListModels` (class defaults, then allowlist, then each connected provider's live model list, with pricing and context length, cached per credential fingerprint, `degraded` flag) | `services/model-gateway/src/list-models.ts`, `provider-catalog.ts`, `providers/cache.ts`; `proto/platform/v1/model.proto` |
| Model resolution for each call | `resolveModel` in `services/model-gateway/src/connected.ts` |
| Provider adapter interface (`generate`, `verify`), with Anthropic, OpenAI-compatible (OpenAI, OpenRouter) and ChatGPT-subscription adapters | `services/model-gateway/src/providers/types.ts`, `anthropic.ts`, `openai-compat.ts`, `openai-chatgpt.ts` |
| Per-user credentials in Vault (`secret/users/<uid>/llm/<provider>`), with no operator keys and no operator fallback | `services/model-gateway/src/vault.ts`, `services/model-gateway/README.md` |
| Per-agent override stored in the agent definition `spec.model {provider, id}`, set through `AgentAdmin.SetAgentModel` with `expected_version` | `proto/registry/v1/agent_admin.proto`, `services/agent-registry/src/definitions.ts` |
| REST: `GET /v1/models` and `PUT /v1/agents/{id}/model` | `services/platform-api/src/models.ts`, `agent-model.ts` |
| Model picker UI | `apps/web-app/src/settings/ProviderModelPicker.tsx`, `ModelSection.tsx` |
| Agent isolation of model settings | `packages/integration-tests/src/platform-api/agent-model-isolation.db.test.ts` |
| agent-worker passes `spec.model` and the task class to the gateway | `buildGenerateRequest` in `services/agent-worker/src/activities/step-request.ts` |
| Token usage per call, recorded in `step.model_call` (provider, model, input, output and cache tokens) | `services/agent-worker/src/activities/step.ts`, `packages/runtime-contracts/src/task-events.ts` |
| Retries: 429/5xx and dropped connections with exponential backoff (4 retries, honours Retry-After) and one recovery from a 401, then `Unavailable` | `services/model-gateway/src/call-provider.ts` |

## Decisions

### 1. The catalogue is the source of truth for what can be selected
- model-gateway owns `ListModels`, and agent-registry owns `SetAgentModel`. platform-api only composes the two.
- A pair `provider:model` can be selected only if it is a class default, in `MODEL_ALLOWLIST`, or in the live catalogue of a provider **the user has connected**. Anything else is `PermissionDenied` ("model not allowed").
- platform-api checks the pair against `ListModels` before saving (`modelAvailable` in `agent-model.ts`). The gateway checks again on every `Generate`, so a stale pair can never run.
- `default_for` is a repeated, enum-ordered list (`COORDINATOR`, `TRIAGE`). Proto enum names map to the short REST names in `packages/api-contract/src/model-selection.ts`.
- If Vault fails, the call fails closed (`Unavailable`). A partial model list is never served as if it were complete. If a provider's catalogue fetch fails, the last good list is served; with no last good list, that provider is left out and `degraded = true`.

### 2. Per-agent resolution order
For each model call, the gateway resolves:
1. **The agent override** (`spec.model`), if it is set, allowed (decision 1), and its provider is connected and usable. If the override is set but not usable, the call **fails** with `provider_not_connected`, `provider_needs_reauth` or `model not allowed`. It does not silently run on another model, because the user chose that model for that agent.
2. Otherwise, the **class default**: the first entry in `MODEL_FRONTIER` (COORDINATOR) or `MODEL_CHEAP` (TRIAGE) whose provider the user has connected. A provider the list does not name still gets its shipped default appended after the listed entries (`withProviderDefaults`).
3. Otherwise `provider_not_connected`, and the agent shows a "connect a provider" state.

**Built (#174):** `rpc ResolveModel` in `proto/platform/v1/model.proto` (`services/model-gateway/src/resolve-model.ts`) runs the same resolution without calling a provider. `GET /v1/agents/{id}` returns `effective_model {provider, model, source: agent|default, status}`, or `null` when the gateway is unreachable (zod `EffectiveModel` in `packages/api-contract/src/model-selection.ts`). The web app shows it on the agent's Overview tab (**built**, #217: `apps/web-app/src/agents/EffectiveModelSection.tsx`).

### 3. Provider adapter interface
Each provider is a `ProviderAdapter { generate(auth, req): ProviderReply; verify(auth) }` taking a provider-neutral request and reply (`providers/types.ts`). To add a provider (for example vLLM for open-weight models, as the overview plans), you add one adapter plus a catalogue fetcher, and add the provider to `PROVIDERS` and the agent-definition JSON schema enum (`services/agent-registry/src/spec/agent-definition.schema.json`). Nothing outside model-gateway calls a provider SDK.

### 4. Where API keys live
- Keys and subscription tokens live only in Vault, per user, at `secret/users/<uid>/llm/<provider>`.
- **Never** in the agent row, the definition spec, Postgres, logs or events.
- Only model-gateway reads them. platform-api writes them through `ProviderConnections` and never reads them back.
- Catalogue caches are keyed by a SHA-256 fingerprint of the credential, never the credential itself.

### 5. Fallback when a provider is down
- **Agent override:** no automatic cross-provider fallback (decision 2). After retries, the task fails with `provider_unavailable`. The failure surfaces through the existing task failure path, so the user sees which agent is stuck and why.
- **Class default:** if the chosen entry's provider is `Unavailable` after retries, the gateway tries the **next connected entry** in the same class list, once per call. The response reports `fallback_from`, which is recorded on `step.model_call`. **Built (#177):** `failoverPair` in `services/model-gateway/src/failover.ts`, field `fallback_from = 12` on `GenerateResponse`.
- The Policy Guard intent judge keeps its reserved quota (as in the overview) and fails closed to "ask" if the gateway is down. That rule is unchanged.

### 6. Per-model cost accounting
- Cost is computed **in the gateway** at call time: tokens multiplied by the catalogue's `pricing` (USD per 1M, input and output; cached input is billed at the input rate unless the catalogue provides a cache price). The result is returned on `GenerateResponse` as integer micro-dollars, with `pricing_known` set to false when the catalogue has no price.
- agent-worker copies it onto `step.model_call`. The event log stays the single record; there is no separate billing table in v1.
- Totals per agent and per model are read from `step.model_call` by platform-api.
- **Built (#175):** `services/model-gateway/src/cost.ts`, plus `cost_usd_micros = 10` and `pricing_known = 11` on `GenerateResponse`, copied to `step.model_call` as `costUsdMicros` and `pricingKnown`.
- **Built (#176):** `GET /v1/agents/{id}/usage?from&to` (`services/platform-api/src/agent-usage.ts`, zod in `packages/api-contract/src/agent-usage.ts`, index in `0039_event_agent_type_idx.sql`). It returns totals and per-model rows with `cost_complete`.
- Budgets: per-agent daily and monthly spend limits enforced in agent-worker are **planned** (#216). They read the same events.
- **Built since (#216):** the budgets above, enforced in agent-worker (`services/agent-worker/src/activities/budget.ts`, `0045_agent_budgets.sql`, `0049_agent_period_spend.sql`) and set in the web app (`apps/web-app/src/agents/AgentBudgetSection.tsx`).

### 7. Error mapping (REST)
`PUT /v1/agents/{id}/model`:
| Status | Cause |
|---|---|
| 400 | `invalid_body`, `model_incomplete`, `unknown_provider`, `model_not_available` |
| 403 | `PermissionDenied` |
| 404 | another user's agent |
| 409 | `version_conflict`, with the current agent in the body |
| 422 | `eval_required`, `eval_failed` or `no_active_definition` from the eval gate |
| 503 | gateway or admin unavailable |

Registry outages map to 503 `registry_unavailable` (#178, built).

## Consequences
- Every agent can run a different model, and resolution, failover and cost are built. What's left: showing the effective model and usage in the web app (#217) and enforcing budgets (#216).
  - **Built since:** both (#217, #216).
- Because there is no silent fallback for overrides, a provider outage stops the agents pinned to it. That is deliberate: users must be able to trust that the model they picked is the one that runs.
- Cost depends on catalogue pricing, which OpenRouter provides. For Anthropic and OpenAI the live list has no prices, so cost shows as unknown (`pricing_known = false`) until we add a static price table. That is listed as an open question.
  - **Built since (#492):** the static price table, `services/model-gateway/src/static-pricing.ts`, used by `provider-catalog.ts` when there is no live price. A model in neither source still shows as unknown.

## Open questions
1. A static price table for Anthropic and OpenAI models, which have no pricing endpoint. Where should it live (config or a checked-in JSON) and who updates it?
   - **Built since (#492):** it is checked in as TypeScript, `services/model-gateway/src/static-pricing.ts`, with the date of the prices in `PRICES_AS_OF`. This record does not say who updates it.
2. Opt-in fallback for overrides (per-agent "allow fallback to class default"). Not in v1. Revisit if outages hurt.
