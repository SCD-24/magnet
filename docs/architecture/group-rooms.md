# Group rooms: multi-agent chat

Status: accepted and implemented (updated Oct 18, 2026). Tracks #43. Owner: Magnet Architect.

## Model
- **A room is a thread.** `runtime.room.id` is used as the `thread_id`, so history (`GET /v1/threads/{roomId}/events`), streaming (`/v1/stream`) and the #78 agent-message rows work with no changes.
- `runtime.room (id, user_id, title, lead_agent_id, archived_at, version)` and `runtime.room_member (room_id, user_id, agent_id, wake 'mention'|'all', joined_at)`, with RLS on `app.user_id`. Members and the lead must be agents the user owns, and the lead must be a member. Up to 8 agent members. The owner is the only human (multi-user rooms are not in v1). Migration `db/migrations/0030_rooms.sql`; zod in `packages/api-contract/src/rooms.ts`.

## Turn-taking for user messages (`services/agent-runtime/src/routing.ts`)
When a user message lands in a room thread:
1. @mentioned members each get a task. Mentions of non-members are ignored and recorded as `room.mention_ignored`.
2. If no one is mentioned: the room's lead gets the task. If there is no lead, members set to `wake = 'all'` get it. Otherwise no one is woken, and the UI shows a hint.
3. A hard cap, `ROOM_MAX_WAKES_PER_MESSAGE` (default 3), bounds model cost. Extra targets are dropped and recorded as `room.wake_capped`, which lists who was skipped.
4. All tasks from one message share a `correlation_id`, so the #77 per-correlation wake cap also bounds the follow-up chatter.

Events `room.mention_ignored` and `room.wake_capped` have trust `system` and source `agent-runtime` (migration `0033_room_events.sql`). Non-room threads keep the original targeting: `targetAgentId`, then mentions, then the default agent.

## Agents addressing each other (#139)
- Agents wake each other **only by @mention**. A mention writes one #74 envelope row (`runtime.agent_message`) per recipient, with a new `room_id`, `thread_id = room.id`, a shared `correlation_id` and `hop + 1`. RLS checks that sender and recipient are members. Migration `db/migrations/0036_room_messages.sql` adds `room_id`, the `room_id = thread_id` check and the membership check in the RLS policy. Recipient planning is in `services/agent-runtime/src/agent-message-recipients.ts`.
- The delivery subscriber from #76 wakes each recipient with a fresh task. There is no long-running per-agent workflow, as decided in #42.
- The #77 hop limit, wakes per correlation and per-task fan-out caps apply unchanged.
- A reply with no mention just appears in the room and wakes no one. **There is deliberately no broadcast,** to keep cost bounded.

## API (platform-api, `services/platform-api/src/rooms.ts`, `room-members.ts`)
| Method | Path |
|---|---|
| GET / POST | `/v1/rooms` |
| GET / PATCH | `/v1/rooms/{id}` (`expected_version`; archive through `archived`) |
| PUT / DELETE | `/v1/rooms/{id}/members/{agentId}` (`wake`) |

Posting uses the normal message path (event-ingestion `message.received`) with `threadId = room.id`. An archived room returns 409 `room_archived`, and a non-member `targetAgentId` returns 400. Another user's room returns 404.

## Implementation
- Merged: #136 (schema), #137 (API), #138 (turn-taking).
- Merged: #139 (PR #196), agent mentions over the envelope, with an end-to-end test on real Postgres in `services/agent-runtime/src/agent-message-room.e2e.db.test.ts`.
- Merged: #140 (PR #203), the web-app room view. It adds a Rooms group in the sidebar (`apps/web-app/src/chat/RoomRailGroup.tsx`), the room pane and header (`RoomPane.tsx`, `RoomHeader.tsx`), a create dialog (`CreateRoomDialog.tsx`) and @mention autocomplete in the composer (`mentions.tsx`). Browser tests: `apps/web-app/e2e/rooms.spec.ts`.

## Open questions
1. Multi-user rooms (shared with other people) need a membership model for humans and cross-user RLS. Not in v1.
2. Whether a room-level budget is needed on top of the per-message wake cap, now that cost accounting is built (ADR 0001, #175/#176). Not filed.
