<!-- generated:start cap:agent-workflow -->
# Agent Workflow - Forestree Agent Workspace

Seeded scaffold; the workflow below is agent/team-owned.
<!-- generated:end cap:agent-workflow -->

## Per-change workflow

1. Read the operating contract and the relevant `docs/architecture/` pages.
2. Make the change; keep code and declared architecture coherent.
3. Update agent-owned doc sections you invalidated (never edit inside generated markers).
4. Consult the doc-change matrix when it exists (tooling-owned; may be absent).

## Merge rules

GitHub Actions is off, so the local gate is the only gate; see [merge gate](merge-gate.md).

- Authors run `pnpm gate --pr <n>` after the last push.
- Reviewers and merging agents run `pnpm gate:verify <n>` right before approving or merging, and refuse on any non-zero result (`STALE`, `MISSING`, `FAILED at <step>`, `SKIPPED TESTS: <n>`, `MALFORMED`).
- Any push after the gate makes the result stale, so the gate has to be rerun.
- The block is a self-attestation, not proof. When Actions returns, a small workflow should run `gate:verify` as a required check, and the `Integration` job stays authoritative.
