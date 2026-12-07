# Sync audit: summary

This is a short public summary of an internal audit of the in-VM `/shared` sync (`services/vm-daemon`, the `sync` module), done after #432 and #438. The detailed findings are not published here. They are tracked privately.

## Scope

- The `/shared` sync in the VM daemon: the push path, the pull path, the file watcher and the safe filesystem helpers.
- Out of scope: the server side of the object store, and everything outside the VM daemon.

## Method

- Four reviewers each read one area of the sync code and the tests that cover it.
- Findings were merged and de-duplicated across the four areas.
- Every high and medium finding was re-checked by reading the cited code and the tests that could have disproved it.
- No code was run for the audit, so a finding means the failure follows from the code as read, not that it was reproduced.

## Findings by severity

| Severity | Count |
| -------- | ----- |
| High     | 3     |
| Medium   | 14    |
| Low      | 9     |
| Total    | 26    |

30 findings were reported before de-duplication; 4 were merged into others and none were dropped.

## Status

Findings are tracked privately. Fixes ship as normal pull requests that describe the change generically. This page is not updated per finding.
