SET LOCAL lock_timeout = '5s';

ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL
    AND (actions IS NULL OR (cardinality(actions) <= 100 AND array_position(actions, NULL) IS NULL)));
