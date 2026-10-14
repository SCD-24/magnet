<!-- generated:start edge:policy-engine→model-gateway -->
# Interaction: Policy Guard → Model Gateway

- **Participants:** `policy-engine` → `model-gateway`
- **Transport:** `gRPC (intent judge, dedicated quota; guard fails closed)`
<!-- generated:end edge:policy-engine→model-gateway -->

## Contract

Service `guard.v1.IntentJudge` (`proto/guard/v1/intent_judge.proto`), to be hosted by model-gateway:

```proto
rpc Judge(JudgeRequest) returns (JudgeResponse);
```

- Request: action summary fields, `destination`, **untrusted** `justification` and `taint`.
- Response: `verdict` (ALLOW | ASK | BLOCK) and `reason`.
- The verdict can only tighten a decision; the justification is never authority.
- Fail closed: judge unavailable, error or timeout → ASK.

## Auth

- mTLS; the caller is `spiffe://magnet.local/policy-guard`.

## Flow

1. For actions that need an intent check the guard calls `Judge`.
2. ALLOW leaves the decision unchanged; ASK/BLOCK tighten it.
3. Unavailable judge → ASK (an approval is created).

## Code

- `proto/guard/v1/intent_judge.proto` – service and messages.
- (planned) `services/policy-guard/src` – caller.
- (planned) model-gateway – `IntentJudge` server implementation.
