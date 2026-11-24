## Summary

<!-- What changes and why. Link the issue: Closes #NNN -->

Agent: <handle or "human">

## Local gate

GitHub Actions is off, so the local gate is the only gate. After your last push run `pnpm gate --pr <n>` (see [merge gate](../docs/conventions/merge-gate.md)). It fills in the block below with the head SHA, every step and the test counts. Any later push makes it stale, so rerun it. Reviewers run `pnpm gate:verify <n>` right before approving or merging.

<!-- magnet-gate:start -->
<!-- magnet-gate:end -->

## Notes

- Architecture drift: <!-- docs/architecture or .forestree changes, or "none" -->
- Migrations: <!-- new files in db/migrations (constraints must normalize existing rows first), or "none" -->
- Deploy manifests: <!-- changes to deploy/services.yaml need `pnpm deploy:gen` committed, or "none" -->
