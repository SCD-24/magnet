# agent-worker

`@magnet/agent-worker` is the Agent Instances & Ephemeral Workers component: untrusted TypeScript running as Temporal activity workers that execute each user-defined agent's steps under its pinned definition and own SPIFFE identity, proposing every action to the Policy Guard and having no direct path to tools, the internet, secrets, other agents or approvals (see the Agent Instances & Ephemeral Workers section of `docs/architecture/overview.md`). Currently a stub serving `GET /healthz` on port 4040, plus a placeholder `runAgentStep` activity (no Temporal Worker is started). Commands: `pnpm --filter @magnet/agent-worker dev | test | lint | typecheck | build | start | propose`.

## Dev CLI: propose an action

```sh
pnpm --filter @magnet/agent-worker propose -- --task T --agent A --definition-version V \
  --tool-ref TOOL --destination DEST --credential HANDLE --args '{"k":"v"}' [--request-id ID]
```

`--request-id` defaults to a fresh ULID. The CLI prints the outcome, stage, reason, approval id and the executor result (labelled UNTRUSTED). Required env vars: `GUARD_URL`, and `GUARD_TLS_CERT`, `GUARD_TLS_KEY`, `GUARD_TLS_CA` (file paths to the mTLS material).

`runAgentStep` stays a stub until the agent runtime lands.
