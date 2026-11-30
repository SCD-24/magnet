-- Owning component: policy-engine (paste view taint reads; additive, idempotent).
-- A files@1:view of the user's own pasted text adds no web label to the task's taint floor. The
-- guard (a member of policy_owner) decides that from the database, never from the call alone: the
-- task's starting event (runtime.task.source_event_id joined to event_log.event.id) must be the
-- user's own web-app message.received carrying a source 'paste' reference to exactly the viewed
-- path, version and sha256, and the stored computer.shared_file row must still be that version and
-- sha256 with a text/plain content type. Read-only column grants, as in 0085 and 0143; USAGE on
-- the three schemas is already granted (0034, 0085). Every row stays filtered by the tables' own
-- tenant_isolation policies on app.user_id, which the guard sets before every read.
GRANT SELECT (source_event_id) ON runtime.task TO policy_owner;
GRANT SELECT (id) ON event_log.event TO policy_owner;
GRANT SELECT (user_id, path, version, sha256, content_type) ON computer.shared_file TO policy_owner;
