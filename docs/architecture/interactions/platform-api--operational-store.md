<!-- generated:start edge:platform-api→operational-store -->
# Interaction: Platform API → Postgres

- **Participants:** `platform-api` → `operational-store`
- **Transport:** `SQL read (task board; RLS by user_id); SQL read/write scheduling.routine (routines CRUD; RLS by user_id); SQL write runtime.room / runtime.room_member via platform_api_rooms (rooms; RLS by user_id); runtime.user_secret metadata via platform_api_secrets (select, insert, update; delete revoked rows only); runtime.user_skills, runtime.skill_setting, runtime.skill_version and runtime.skill_proposal via platform_api_skills; runtime.user_setup via platform_api_setups · event_log: SQL read / LISTEN (live stream, user-scoped); SQL append (shared_file.* audit events, room.pause_resumed, room.lead_changed and task.feedback only; role-restricted)`
<!-- generated:end edge:platform-api→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
