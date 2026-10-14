# egress-proxy

The Egress Proxy is the only path for outbound requests carrying credentials: it verifies signed Execution Tokens, strips caller-supplied `Authorization`, injects credentials it owns and forwards the request. This crate is currently a stub exposing `/healthz` (default port 4210) and a `guard.v1.KeyDistribution` gRPC server (default port 4211) whose `PublishKeys` returns `Unimplemented`. Configure with `PORT`, `GRPC_PORT` and `LOG_LEVEL`.
