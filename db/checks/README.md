# db/checks

Read-only audit queries for an operator. They are not migrations: nothing here runs on `migrate`,
and none of them changes data. Each file holds one `SELECT` that must return **no rows** on a
healthy database, and says in its header when to run it.

Run them as a role that bypasses row-level security (the tables are `FORCE ROW LEVEL SECURITY`;
any other role sees only its own `app.user_id` rows, so an empty result proves nothing):

```sh
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/checks/<file>.sql
```

| File                             | Finds                                                                                     | Issue |
| -------------------------------- | ----------------------------------------------------------------------------------------- | ----- |
| `stored-first-party-actions.sql` | stored spec versions that name a first-party action the tool no longer has (any version)  | #841  |
| `stored-tool-actions.sql`        | stored spec versions whose user or MCP tool entry names a missing tool, version or action | #861  |
| `null-grant-actions.sql`         | non-deny tool grants with `actions IS NULL`, which block every call of the tool           | #837  |

The DB tests `first-party-actions-audit.db.test.ts` and `stored-tool-actions-audit.db.test.ts`
(agent-registry) run the files against a migrated database. None of the queries has been run
against production data.

## User and MCP tools (#861)

`FIRST_PARTY_ACTION_RENAMES` covers first-party tools only, and stays that way. The actions of a user
or MCP tool do not change under a stored spec: its versions are insert-only rows of the user's own, so a
stored `tool_id@version` names the same actions for good, and a new version is one the user picks.
There is nothing to rename. The tool id keeps the two apart: a user tool id is a ULID and an MCP
tool id is `mcp_<server ULID>_<name>`, never a first-party id (tests in api-contract and
tool-mcp-registry pin both shapes). A grant and a `tool_ref` scope an action by its tool id, so a
user action that shares a name with a first-party action, current or removed, is not a collision.
`stored-tool-actions.sql` lists what can still be stale for these tools: an entry whose tool,
version or action does not exist, or whose tool belongs to another user. Under row-level security
every other user's tool shows as `unknown_tool`, so run it as a role that bypasses it.
