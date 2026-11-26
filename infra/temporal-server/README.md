# Magnet Temporal server (authorizer and claim mapper, #946)

Stock `go.temporal.io/server` v1.32.2 (the version of the 1.8.0 subchart and `docker-compose.yml`) with one
change: the frontend uses Magnet's claim mapper and authorizer instead of the ones chosen by the
`global.authorization` config block. `main.go` is the upstream `cmd/server/main.go` of that version with the
authorization block replaced; re-diff it on every Temporal upgrade.

## What it does

- `authz/mapper.go`: **claim mapper.** The caller identity is the single SPIFFE URI SAN
  (`spiffe://<trust domain>/<service>`) of the client certificate that chained to the frontend's client CA.
  The subject CN is not used. A certificate with no URI SAN, two URI SANs, a foreign trust domain, a name that
  is not in the policy (`agent/<id>`, `vm/<id>`, another service, the frontend certificate) gets **no claims**.
  The mapper hands out no roles; it only names the caller.
- `authz/authorizer.go`: **authorizer.** Deny by default. Allowed only in the configured namespace; no
  cluster-scope API for anyone; health and `GetSystemInfo` stay open.
- `authz/policy.go`: the table:

| SPIFFE id                       | Grant                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-runtime`, `agent-worker` | every namespace-scoped workflow-service method up to Writer (poll/respond/heartbeat, start, signal, cancel, describe). Never the namespace administration APIs. |
| `task-scheduler`                | `StartWorkflowExecution`, `DescribeNamespace`                                                                                                                   |
| `policy-guard`                  | `SignalWorkflowExecution`                                                                                                                                       |

Namespace administration is not reachable on the public frontend for any of the four identities. Temporal's own services (`AuthType` `temporal`, subject `internal`, set by Temporal's internal claim mapper on `internal-frontend`) are allowed everything; `SpiffeMapper` only produces `mtls` claims, so a public client cannot present itself as internal. The chart enables `internal-frontend` (slice 2), so the system worker, admin-tools and the namespace job use it and never need a grant on the public frontend.

## Settings (environment of the frontend pods)

| Variable                       | Default        |                                                                                                                  |
| ------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `MAGNET_TEMPORAL_TRUST_DOMAIN` | `magnet.local` | bare trust domain                                                                                                |
| `MAGNET_TEMPORAL_NAMESPACE`    | `default`      | the one reachable namespace                                                                                      |
| `MAGNET_TEMPORAL_AUTHZ_MODE`   | `enforce`      | `audit`: log `would-deny` (API, namespace, SPIFFE id), then allow. Any other value stops the server at start-up. |

## Rollout

Run `audit` for one release, check the frontend logs show no `Temporal call would be denied` line for the four
clients, then switch to `enforce`. The chart (`deploy/helm/magnet`) runs this image in `enforce` mode explicitly and refuses
`audit` without `temporalAuthz.allowAudit=true`; the kind smoke (`deploy/ci/check-temporal-tls.sh`) checks the denials.

## Tests

```sh
cd infra/temporal-server && go test ./...
```

Needs Go 1.26.10 or newer (the `go.temporal.io/server` v1.32.2 requirement).
