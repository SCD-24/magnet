GRANT SELECT (source_event_id) ON runtime.task TO policy_owner;
GRANT SELECT (id) ON event_log.event TO policy_owner;
GRANT SELECT (user_id, path, version, sha256, content_type) ON computer.shared_file TO policy_owner;
