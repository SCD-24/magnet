# channel-gateway

Entry point for Slack, Teams, email and SMS. Verified inbound messages become tasks in Magnet; agent replies, results and approval prompts are delivered back through the same channels.

## Routes

| Route                             | Server                                        | Auth                             | Purpose                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                    | public (`PORT`, default 4020)                 | none                             | liveness                                                                                                                                                                  |
| `POST /channels/:channel/webhook` | public                                        | provider signature               | `slack`, `teams`, `email`, `sms`. Unknown or unconfigured channel → 404, bad signature → 401, oversize → 413. The provider is answered 200 before downstream work starts. |
| `POST /internal/notify`           | internal mTLS (`INTERNAL_PORT`, default 4021) | caller SPIFFE id `agent-runtime` | deliver a `NotifyRequest`. 200 ok, 400 invalid, 403 destination not owned, 422 provider 4xx, 502 provider 5xx.                                                            |

The internal server starts only when `GATEWAY_TLS_CERT`, `GATEWAY_TLS_KEY` and `GATEWAY_TLS_CA` are all set; setting them also starts the internal listener on `INTERNAL_PORT` (4021). In Compose only agent-runtime reaches it, and the port is not published to the host. The Policy Guard and event-ingestion clients present the same `GATEWAY_TLS_*` identity. `INGESTION_URL` must point at event-ingestion's `CHANNEL_PORT` mTLS listener (`https://event-ingestion:4011` in Compose), not its public `PORT` 4010. Logs carry ids only — never message text, link/approval codes, tokens or secrets.

## Environment

| Variable                                                                    | Purpose                                                                                                                                                         |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`, `INTERNAL_PORT`, `LOG_LEVEL`                                        | listeners and log level                                                                                                                                         |
| `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`                                   | enable Slack                                                                                                                                                    |
| `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`                                        | enable Teams                                                                                                                                                    |
| `TEAMS_SERVICE_URL_HOSTS`                                                   | optional comma-separated allow-list of activity `serviceUrl` hosts (`*.x` wildcards); default `smba.trafficmanager.net,*.botframework.com,*.trafficmanager.net` |
| `MAILGUN_SIGNING_KEY`, `SMTP_URL`, `EMAIL_FROM`                             | enable email                                                                                                                                                    |
| `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, `TWILIO_FROM`, `PUBLIC_BASE_URL` | enable SMS (`PUBLIC_BASE_URL` is used to validate signatures)                                                                                                   |
| `WEB_APP_URL`                                                               | base of approval links (`/?approval=<id>`)                                                                                                                      |
| `INGESTION_URL`, `REGISTRY_URL`, `GUARD_URL`                                | downstream services (mTLS for `https://`); `INGESTION_URL` targets event-ingestion's `CHANNEL_PORT` (4011)                                                      |
| `GATEWAY_TLS_CERT`, `GATEWAY_TLS_KEY`, `GATEWAY_TLS_CA`                     | mTLS material: the one client identity for the Guard and ingestion clients, and the `INTERNAL_PORT` listener                                                    |

A channel is enabled only when all of its variables are set.

## Channel setup

- **Slack**: Events API request URL `…/channels/slack/webhook` (subscribe to `message.im` and `app_mention`); Interactivity URL is the same. Bot scopes: `chat:write`, `im:history`, `app_mentions:read`. Requests older than 5 minutes are rejected.
- **Teams**: register a Bot Framework bot with messaging endpoint `…/channels/teams/webhook`; tokens are validated against the Bot Framework JWKS (issuer `https://api.botframework.com`, audience `TEAMS_APP_ID`). The activity `serviceUrl` must be https, on the allow-list and equal to the JWT `serviceurl` claim when present (else 401); it is re-checked before every outbound send.
- **Email**: Mailgun inbound route forwarding to `…/channels/email/webhook`. Mail must pass DKIM for a domain equal to (or a parent of) the From domain, or SPF with an envelope sender aligned to the From domain; when the replay-token cache is full of live tokens the webhook answers 429. timestamps must be within 15 minutes and tokens cannot be replayed. Quoted history and signatures are stripped. Replies go out via `SMTP_URL`.
- **SMS**: Twilio messaging webhook `…/channels/sms/webhook` (POST). Outbound messages over 1600 characters are split.

## Linking an account

An unlinked sender is not forwarded. Replying `link` returns a one-time code; enter it in the Web App under Settings → Channels within 10 minutes. Other messages from unlinked senders get one short notice per conversation per hour.

## Approvals and risk ceilings

Approvals are decided in channel with `APPROVE <code>` / `REJECT <code>` (email), `YES <code>` / `NO <code>` (SMS) or buttons (Slack, Teams). Policy Guard enforces the ceilings:

| Channel      | Can approve                                                  |
| ------------ | ------------------------------------------------------------ |
| Slack, Teams | up to `write_reversible`                                     |
| Email, SMS   | read only                                                    |
| any          | `write_irreversible` and `spend` always via the Web App link |

`/internal/notify` never accepts a link from its caller: `approval.webLink` is not in the schema, and an approval marked `webOnly` gets `<WEB_APP_URL>/?approval=<id>` built by the gateway (no `WEB_APP_URL`: plain text, no button, no code). The digest signal to agent-runtime carries ids only and the flush re-reads the content from the database (#920). `/internal/notify` cross-checks SMS (`conversationRef` = recipient number) and email (`address` = recipient) against the checked identity (403 on mismatch); Slack and Teams conversation refs are opaque and are not cross-checked. Slack events are de-duplicated by `event_id` (1 h) and retries are acked without re-forwarding.

Over-ceiling attempts are answered with a pointer to the Web App link.
