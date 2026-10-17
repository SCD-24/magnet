<!-- generated:start edge:web-app→platform-api -->
# Interaction: Web App → Platform API

- **Participants:** `web-app` → `platform-api`
- **Transport:** `HTTPS / WebSocket (OIDC bearer)`
<!-- generated:end edge:web-app→platform-api -->

## Contract

- `POST /v1/agents` (New agent modal; `api.createAgent`): body `{ handle, role, title?, provider?, model? }`
  where `role` is `coordinator | dev | design | qa | pm | custom` and `provider`/`model` go together
  or are both omitted (the platform's COORDINATOR default). `201` returns the agent; `409`
  (`reason: handle_taken`) means the handle is in use, `400` (`invalid_handle`) a malformed one.
  The web app validates the handle first (lowercase letters, digits, hyphens; 3-32 characters) and
  lists the new agent in the sidebar from the response, without refetching `GET /v1/agents`.
- Other calls: see `services/platform-api` and `apps/web-app/src/api.ts`.

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
