-- Read-only emptiness check for infra/temporal/schema.sh, run as
-- `temporal-sql-tool --db <db> setup-schema --disable-versioning -f <this file>`, which executes only
-- the statements in this file. Raises 'temporal-schema: database is not empty' when the database
-- holds any relation (table, view, sequence, ...) outside the system schemas. It reads pg_catalog,
-- not information_schema, so relations the temporal role has no privileges on are counted too.
-- The tool splits statements at lines ending in ';', so the DO block stays on one line.
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema') THEN RAISE EXCEPTION 'temporal-schema: database is not empty'; END IF; END $$;
