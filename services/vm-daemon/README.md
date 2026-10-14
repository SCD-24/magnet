# vm-daemon

The VM daemon runs inside each Agent VM and is the in-VM control point through which the platform drives the agent's sandboxed environment. This crate is currently a stub exposing only `/healthz` (default port 4230). Configure with `PORT` and `LOG_LEVEL`.
