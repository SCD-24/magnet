# Group rooms: multi-agent chat

Status: accepted and implemented (updated Dec 25, 2026). Tracks #43. Owner: Magnet Architect.

## Model
- **A room is a thread.** `runtime.room.id` is used as the `thread_id`, so history (`GET /v1/threads/{roomId}/events`), streaming (`/v1/stream`) and the #78 agent-message rows work with no changes.
- `runtime.room (id, user_id, title, lead_agent_id, archived_at, version)` and `runtime.room_member (room_id, user_id, agent_id, wake 'mention'|'all', joined_at)`, with RLS on `app.user_id`. Members and the lead must be agents the user owns, and the lead must be a member. Up to 8 agent members. The owner is the only human (multi-user rooms are not in v1). Migration `db/migrations/0030_rooms.sql`; zod in `packages/api-contract/src/rooms.ts`.

## Turn-taking for user messages (`services/agent-runtime/src/room-routing.ts`, `pickRoomTargets` in `packages/api-contract/src/rooms.ts`)
A message with `targetAgentId` addresses only that agent, and its @mentions are not read (a target that is not a member is treated like a mention of a non-member). A side question (`side`) wakes only its `targetAgentId` or, without one, its single mention; with no mention or several it wakes no one. Otherwise, when a user message lands in a room thread:
1. The **first** @mentioned member gets a task. Other mentioned members are not woken by the message; they are passed on as "also named". Mentions of non-members are ignored and recorded as `room.mention_ignored`.
2. If no member is mentioned, the room's lead gets the task. A room with 2 or more agents must have a lead: when it is created without one, the default agent is picked if it is a member, else the first agent, and clearing the lead later is refused with 409 `lead_required` (`services/platform-api/src/room-lead.ts`). Without a lead:
   - a message with no mention wakes every member;
   - a message that names only non-members wakes the members set to `wake = 'all'`.
3. Broadcast handles are reserved. `@everyone` and `@all` wake every member, up to `ROOM_EVERYONE_MAX_WAKES` (8). A message whose only mention is `@here` wakes no one.
4. In all other cases a hard cap, `ROOM_MAX_WAKES_PER_MESSAGE` (code default 3; the shipped Compose and Helm configuration sets 6, `deploy/services.yaml`), bounds model cost. Extra targets are dropped and recorded as `room.wake_capped`, which lists who was skipped.
5. All tasks from one message share a `correlation_id`, so the #77 per-correlation wake cap also bounds the follow-up chatter.

Events `room.mention_ignored` and `room.wake_capped` have trust `system` and source `agent-runtime` (migration `0033_room_events.sql`). Later room events:
- `room.no_target`: no one was woken (`0052_room_no_target_event.sql`). It is not recorded for a message whose only mention is `@here`, or in an archived room.
- `room.paused`, `room.pause_resumed` and `room.wake_held`: pausing and resuming a room's agent wakes (`0063_room_pause_resumed.sql`, `0279_room_pause.sql`).
- `room.lead_changed` (`0141_room_lead_changed.sql`) and `room.deleted` (`0051_agent_room_permanent_delete.sql`).

Non-room threads keep the original targeting: `targetAgentId`, then mentions, then the default agent.

## Agents addressing each other (#139)
- Agents wake each other **only by @mention**. A mention writes one #74 envelope row (`runtime.agent_message`) per recipient, with a new `room_id`, `thread_id = room.id`, a shared `correlation_id` and `hop + 1`. RLS checks that sender and recipient are members. Migration `db/migrations/0036_room_messages.sql` adds `room_id`, the `room_id = thread_id` check and the membership check in the RLS policy. Recipient planning is in `services/agent-runtime/src/agent-message-recipients.ts`.
- The delivery subscriber from #76 wakes each recipient with a fresh task. There is no long-running per-agent workflow, as decided in #42.
- The #77 hop limit, wakes per correlation and per-task fan-out caps apply unchanged.
- A reply with no mention just appears in the room and wakes no one. **There is deliberately no broadcast for agents,** to keep cost bounded: `resolveReplyTargets` (`services/agent-runtime/src/room-routing.ts`) drops the reserved handles, so `@everyone` in an agent's reply wakes no one. Unlike a user message, a reply can wake several mentioned members, up to `ROOM_MAX_WAKES_PER_MESSAGE`.

## API (platform-api, `services/platform-api/src/rooms.ts`, `room-members.ts`)
| Method | Path |
|---|---|
| GET / POST | `/v1/rooms` |
| GET / PATCH | `/v1/rooms/{id}` (`expected_version`; archive through `archived`) |
| DELETE | `/v1/rooms/{id}` (archived rooms only, else 409 `not_archived`) |
| PUT / DELETE | `/v1/rooms/{id}/members/{agentId}` (`wake`) |
| POST | `/v1/rooms/{id}/pauses`, `/v1/rooms/{id}/pauses/{pauseId}/resume` (`services/platform-api/src/room-pauses.ts`) |

Posting uses the normal message path (event-ingestion `message.received`) with `threadId = room.id`. An archived room returns 409 `room_archived`, and a non-member `targetAgentId` returns 400. Another user's room returns 404.

## Implementation
- Merged: #136 (schema), #137 (API), #138 (turn-taking).
- Merged: #139 (PR #196), agent mentions over the envelope, with an end-to-end test on real Postgres in `packages/integration-tests/src/agent-runtime/agent-message-room.e2e.db.test.ts`.
- Merged: #140 (PR #203), the web-app room view. It adds a Rooms group in the sidebar (`apps/web-app/src/chat/RoomRailGroup.tsx`), the room pane and header (`RoomPane.tsx`, `RoomHeader.tsx`), a create dialog (`CreateRoomDialog.tsx`) and @mention autocomplete in the composer (`mentions.tsx`). Browser tests: `apps/web-app/e2e/rooms.spec.ts`.

## Open questions
1. Multi-user rooms (shared with other people) need a membership model for humans and cross-user RLS. Not in v1.
2. Whether a room-level budget is needed on top of the per-message wake cap, now that cost accounting is built (ADR 0001, #175/#176). Not filed.
