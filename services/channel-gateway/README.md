# channel-gateway

`@magnet/channel-gateway` normalises messages from web/mobile, Slack, Teams, email and SMS and parses @handle mentions (each mentioned agent gets a task linked as a group; unaddressed messages go to the user's default agent), and delivers replies, approval prompts and batched notifications with per-agent quiet hours (see the Channel Gateway section of `docs/architecture/overview.md`). Currently a stub serving `GET /healthz` on port 4020. Commands: `pnpm --filter @magnet/channel-gateway dev | test | lint | typecheck | build | start`.
