# policy-guard

The Policy Guard is the sole authority for agent actions and approvals: it evaluates proposed actions, persists decisions, mints Execution Tokens and records approval decisions. This crate is currently a stub exposing `/healthz` (default port 4200) and a `guard.v1.PolicyGuard` gRPC server (default port 4201) whose RPCs all return `Unimplemented`. Configure with `PORT`, `GRPC_PORT` and `LOG_LEVEL`.
