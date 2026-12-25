<!-- generated:start edge:platform-api→operational-store -->
# Interaction: Platform API → Postgres

- **Participants:** `platform-api` → `operational-store`
- **Transport:** `SQL read (task board; RLS by user_id); SQL read/write scheduling.routine (routines CRUD; RLS by user_id); SQL write runtime.room / runtime.room_member via platform_api_rooms (rooms; RLS by user_id); runtime.user_secret metadata via platform_api_secrets (select, insert, update; delete revoked rows only); runtime.user_skills, runtime.skill_setting, runtime.skill_version and runtime.skill_proposal via platform_api_skills; runtime.user_setup via platform_api_setups; development plans via platform_api_plans: SELECT on the runtime.plan* tables (including runtime.plan_gate), runtime.repo_map and policy.pr_block_notice, changed only through the runtime.plan_approve, runtime.plan_clear_risk, runtime.plan_ack_finding, runtime.plan_gate_ack and runtime.dev_agent_setting_set functions · event_log: SQL read / LISTEN (live stream, user-scoped; step.model_call rows for a plan's rounds and tokens); SQL append (shared_file.* audit events, room.pause_resumed, room.lead_changed and task.feedback only; role-restricted) · repository checks: SELECT of runtime.repo_check, repo_check_proposal, verify_run, verify_result, verify_test and the user's decisions through runtime.repo_check_decide, repo_check_set, repo_check_remove, repo_setting_set (platform_api_plans) · development settings: runtime.dev_settings_for (read) and runtime.dev_setting_put (write) as platform_api_plans, SELECT on runtime.dev_setting; the user's follow-up setting changes through runtime.dev_user_setting_set; the Plan view's gate and checks values, the follow-up setting route and the Developer gate default read that store · standards: the user's and an agent's document stored as the setting `standards` through runtime.dev_setting_put and read back with SELECT on runtime.dev_setting; a plan's merged standards and its repository document's state through runtime.plan_standards_view; the user's decision on a repository document through runtime.repo_standard_decide (platform_api_plans) · threads and feedback: writes runtime.thread_state (platform_api_threads) and runtime.feedback_report (platform_api_feedback; the admin list reads through the definer runtime.list_feedback_reports); event_log: also appends thread.compact_requested and room.paused`
<!-- generated:end edge:platform-api→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
