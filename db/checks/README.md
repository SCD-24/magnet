# db/checks

Read-only audit queries for an operator. They are not migrations: nothing here runs on `migrate`,
and none of them changes data. Each file holds one `SELECT` that must return **no rows** on a
healthy database, and says in its header when to run it.

Run them as a role that bypasses row-level security (the tables are `FORCE ROW LEVEL SECURITY`;
any other role sees only its own `app.user_id` rows, so an empty result proves nothing):

```sh
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/checks/<file>.sql
```

| File                             | Finds                                                                                    | Issue |
| -------------------------------- | ---------------------------------------------------------------------------------------- | ----- |
| `stored-first-party-actions.sql` | stored spec versions that name a first-party action the tool no longer has (any version) | #841  |
| `null-grant-actions.sql`         | non-deny tool grants with `actions IS NULL`, which block every call of the tool          | #837  |

The DB tests `first-party-actions-audit.db.test.ts` (agent-registry) run both files against a
migrated database. Neither query has been run against production data.
