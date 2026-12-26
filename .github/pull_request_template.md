<!-- We take pull requests only from collaborators. Read CONTRIBUTING.md first. We review a pull request only after you post the agreement comment from CONTRIBUTING.md on it. -->

## Summary

<!-- What changes and why. Link the issue: `Closes #NNN` when this PR fully fixes it (every acceptance item done, so the merge closes it). Use `Refs #NNN` only for partial work, and then list what remains here or in an issue comment. -->

Agent: <handle or "human">

Task: <!-- task or routine run id, or "none" (optional; gate:verify does not check it) -->

## Local gate

GitHub Actions also runs CI, but the local gate is still required. After your last push run `pnpm gate --pr <n>` (see [merge gate](../docs/conventions/merge-gate.md)). It fills in the block below with the head SHA, every step and the test counts. Any later push makes it stale, so rerun it. Reviewers run `pnpm gate:verify <n> --head <reviewed-sha>` right before approving or merging.

<!-- magnet-gate:start -->
<!-- magnet-gate:end -->

## Not verified

<!-- Checks that did NOT run, e.g. no Docker/Postgres on the VM, `pnpm audit` blocked, one theme of two. One line each with the reason, or "none". Do not write "tested" or "reviewed" for partly covered work. See docs/conventions/agent-workflow.md. -->

## Notes

- Architecture drift: <!-- docs/architecture or .forestree changes, or "none" -->
- Migrations: <!-- new files in db/migrations (constraints must normalize existing rows first), or "none" -->
- Deploy manifests: <!-- changes to deploy/services.yaml need `pnpm deploy:gen` committed, or "none" -->
