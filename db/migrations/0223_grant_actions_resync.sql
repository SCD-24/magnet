-- Owning component: operational-store (schema policy; backfill reads schema registry; idempotent)
-- Refs #830. Re-runs the grant action backfill of 0222_grant_actions.sql.
-- Why: the two migrations named 0222 sort 0222_grant_actions.sql before 0222_web_reach_tools.sql.
-- So on a database that applies both together (or that had only the first), web-reach ran after the
-- backfill and:
--   * gave every agent's `computer` entry the new action `read_page` while the grant row kept the
--     list copied before it, so the Guard answered action_not_granted for computer read_page;
--   * inserted the resolve_link and linkedin_jobs grants with no actions list (NULL, all actions,
--     until some later registry sync writes the list).
-- This sets policy."grant".actions to the union of the actions of the entries naming the tool in
-- the agent's ACTIVE definition, for every grant that has such an entry and whose list differs
-- from it (NULL included). That is the value syncFirstPartyGrants/setGrantActions keeps, so a
-- grant the registry already synced does not change. A grant with no matching entry (a tool no
-- longer on the allowlist, an agent without an active definition, the NULL tool_id wildcard) is
-- left as it is, as in 0222_grant_actions.sql. Running it again changes nothing.
-- Only string elements of an entry's actions list count: jsonb_array_elements_text would turn a JSON
-- null into a SQL NULL element (the registry insert/update policies refuse such a list), and a
-- number or object into its text. The list is rebuilt from scratch, so this also repairs a list
-- 0222 wrote from such a definition.
-- As in 0064, FORCE RLS is lifted only for the backfill (the migrator has no app.user_id) on the
-- three tables read or written and restored in this same transaction.
SET LOCAL lock_timeout = '5s';

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;

UPDATE policy."grant" g
   SET actions = b.actions
  FROM (
    SELECT g2.ctid AS row_id,
           COALESCE((
             SELECT array_agg(DISTINCT act.action)
               FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                           ELSE '[]'::jsonb END) AS e
               CROSS JOIN LATERAL (
                      SELECT x #>> '{}' AS action
                        FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(e -> 'actions') = 'array' THEN e -> 'actions'
                                    ELSE '[]'::jsonb END) AS x
                       WHERE jsonb_typeof(x) = 'string') AS act
              WHERE e ->> 'tool_id' = g2.tool_id
           ), ARRAY[]::text[]) AS actions
      FROM policy."grant" g2
      JOIN registry.agent a ON a.id = g2.agent_id AND a.owner_id = g2.user_id
      JOIN registry.agent_definition d
        ON d.agent_id = a.id AND d.version = a.active_definition_version
     WHERE g2.tool_id IS NOT NULL
       AND EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                       ELSE '[]'::jsonb END) AS m
          WHERE m ->> 'tool_id' = g2.tool_id)
  ) b
 WHERE g.ctid = b.row_id
   AND (g.actions IS NULL OR NOT (g.actions @> b.actions AND g.actions <@ b.actions));

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
