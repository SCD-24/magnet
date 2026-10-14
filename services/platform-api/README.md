# platform-api

`@magnet/platform-api` is the authenticated read/write API for the web and mobile apps: task board, memory, agent CRUD and deploys, registrations, approval decisions and artifact URLs, with every query scoped to the caller's user_id (see the Platform API section of `docs/architecture/overview.md`). Currently a stub serving `GET /healthz` on port 4000. Commands: `pnpm --filter @magnet/platform-api dev | test | lint | typecheck | build | start`.
