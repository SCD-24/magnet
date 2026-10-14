# oauth-broker

The OAuth Broker runs third-party OAuth flows and holds the resulting credentials so that agents never see secrets; the Egress Proxy resolves credential handles through it. This crate is currently a stub exposing only `/healthz` (default port 4220). Configure with `PORT` and `LOG_LEVEL`.
