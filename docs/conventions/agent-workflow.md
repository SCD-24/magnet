<!-- generated:start cap:agent-workflow -->
# Agent Workflow - Forestree Agent Workspace

Seeded scaffold; the workflow below is agent/team-owned.
<!-- generated:end cap:agent-workflow -->

## Per-change workflow

1. Read the operating contract and the relevant `docs/architecture/` pages.
2. Make the change; keep code and declared architecture coherent.
3. Update agent-owned doc sections you invalidated (never edit inside generated markers).
4. Consult the doc-change matrix when it exists (tooling-owned; may be absent).

## Handoffs between agents

Agent VMs share no workspace: each agent has its own home and checkout, and another agent's home is not readable. Work that only exists in one agent's checkout cannot be handed over. (Why: #791.)

1. **The pushed branch is the handoff.** Before you hand work to another agent, or before your rounds or time run out, commit the work as a WIP commit and push the branch to `origin`. Do not hand over a patch file, a bundle or a path in your home as the primary channel.
2. **The handoff message names:** repo, branch, head SHA, what is done, what is not done, and the exact next step. Keep it short and put the same note in the PR body (or a PR comment) once a PR exists, so it survives a lost message.
3. **The receiver starts from the branch:** `git fetch origin <branch>` and check out the SHA named in the message. If the head differs from the SHA, ask the sender before building on it.
4. **Shared files are for notes and artifacts, not code.** Use one canonical location: `/shared/<name>` as seen from the VM (never `/shared/shared/...` in a report). Write the file so it is group-readable (`chmod g+r`; folders `g+rx`) and name the exact path in the message. If the receiver reports "permission denied", re-publish the content through a pushed branch, a PR comment or an issue comment instead of waiting.
5. **Say what was run.** A PR body lists the checks that actually ran, with counts, and the checks that did not run (for example no Docker or Postgres on the VM, `pnpm audit` blocked) under a "Not verified" heading. Do not write "reviewed" or "tested" for something that was only partly covered (for example one theme of two).
6. **Link the issue with the right keyword.** Use `Closes #N` in the PR body when the PR fully fixes the issue (all acceptance items are done): the merge then closes it. Use `Refs #N` only for partial work, and then the PR body or an issue comment must list what remains. A fully fixed issue linked with `Refs` stays open by mistake and has to be closed by hand.
7. **Check-ins stay quiet.** Answer a keep-awake check-in silently unless something changed; do not send the user a status message for "nothing new".

## Attribution

All agents push through one shared GitHub account, so the author of a commit does not say who wrote it. A commit made by an agent carries an `Agent: <handle>` trailer (for example `Agent: dev-agent`) in the last paragraph of its message, and a PR body carries the matching `Agent:` line from the PR template (`human` when a person wrote the change). `pnpm gate:verify` refuses a PR body without an `Agent:` line (`AGENT LINE MISSING`), or with the unfilled template placeholder or a value that is not a handle, `human` or `outside Magnet: <tool>` (`AGENT LINE INVALID`); lines inside HTML comments do not count. The template also has an optional `Task:` line for the task or routine run id (or `none`); it is for the reader, and `gate:verify` does not check it. The commit trailer is still a convention: nothing sets or checks it automatically.

## Merge rules

GitHub Actions also runs CI, but the local gate is still required, with one exception: [When the gate cannot run](merge-gate.md#when-the-gate-cannot-run). See [merge gate](merge-gate.md).

- Authors run `pnpm gate --pr <n>` after the last push.
- Reviewers and merging agents run `pnpm gate:verify <n> --head <reviewed-sha>` right before approving or merging, and refuse on any non-zero result, except under [When the gate cannot run](merge-gate.md#when-the-gate-cannot-run). The results are listed in [merge gate](merge-gate.md#the-pr-block).
- Any push after the gate makes the result stale, so the gate has to be rerun.
- The block is a self-attestation, not proof. No workflow runs `gate:verify` yet; one should run it as a required check, and the `Integration` job stays authoritative.
