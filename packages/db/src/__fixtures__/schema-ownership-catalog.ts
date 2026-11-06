import type pg from 'pg';

/** Anything that can run a query: a pg.Client, a pool client, or a transaction wrapper. */
export type Queryable = Pick<pg.ClientBase, 'query'>;

export interface TableWriteAcl {
  schema: string;
  table: string;
  owner: string;
  grantee: string;
  privilege: string;
}

export interface ColumnWriteAcl extends TableWriteAcl {
  column: string;
}

export interface TableRlsFlags {
  schema: string;
  table: string;
  rowSecurity: boolean;
  forceRowSecurity: boolean;
  hasUserId: boolean;
}

export interface SecurityDefinerFn {
  /** `schema.fn(argtypes)` as printed by `oid::regprocedure`. */
  identity: string;
  owner: string;
  /** EXECUTE grantees; the PUBLIC pseudo-role is reported as 'PUBLIC'. */
  executeGrantees: string[];
}

export interface RoleMembership {
  role: string;
  member: string;
  inheritOption: boolean;
  setOption: boolean;
}

export interface SchemaOwner {
  schema: string;
  owner: string;
}

export interface LoginRole {
  role: string;
  superuser: boolean;
}

export interface OwnershipCatalog {
  tableWriteAcls: TableWriteAcl[];
  columnWriteAcls: ColumnWriteAcl[];
  rlsFlags: TableRlsFlags[];
  securityDefinerFns: SecurityDefinerFn[];
  memberships: RoleMembership[];
  schemaOwners: SchemaOwner[];
  magnetLogins: LoginRole[];
  superusers: string[];
}

const WRITE_PRIVILEGES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];
const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast'];
const MAGNET_LOGIN_PATTERN = 'magnet\\_%';
const PUBLIC_GRANTEE = 'PUBLIC';

const TABLE_ACL_SQL = `
  SELECT n.nspname AS schema, c.relname AS "table", owner.rolname AS owner,
         COALESCE(grantee.rolname, '${PUBLIC_GRANTEE}') AS grantee, a.privilege_type AS privilege
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_roles owner ON owner.oid = c.relowner
   CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
    LEFT JOIN pg_roles grantee ON grantee.oid = a.grantee
   WHERE c.relkind IN ('r', 'p', 'v')
     AND a.privilege_type = ANY($1::text[])
     AND n.nspname <> ALL($2::text[])
   ORDER BY 1, 2, 4, 5`;

const COLUMN_ACL_SQL = `
  SELECT n.nspname AS schema, c.relname AS "table", owner.rolname AS owner,
         COALESCE(grantee.rolname, '${PUBLIC_GRANTEE}') AS grantee, a.privilege_type AS privilege,
         att.attname AS "column"
    FROM pg_attribute att
    JOIN pg_class c ON c.oid = att.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_roles owner ON owner.oid = c.relowner
   CROSS JOIN LATERAL aclexplode(att.attacl) a
    LEFT JOIN pg_roles grantee ON grantee.oid = a.grantee
   WHERE att.attnum > 0 AND NOT att.attisdropped
     AND c.relkind IN ('r', 'p', 'v')
     AND a.privilege_type = ANY($1::text[])
     AND n.nspname <> ALL($2::text[])
   ORDER BY 1, 2, 6, 4, 5`;

const RLS_SQL = `
  SELECT n.nspname AS schema, c.relname AS "table",
         c.relrowsecurity AS "rowSecurity", c.relforcerowsecurity AS "forceRowSecurity",
         EXISTS (SELECT 1 FROM pg_attribute att
                  WHERE att.attrelid = c.oid AND att.attname = 'user_id'
                    AND att.attnum > 0 AND NOT att.attisdropped) AS "hasUserId"
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p')
     AND n.nspname <> ALL($1::text[])
   ORDER BY 1, 2`;

const SECURITY_DEFINER_SQL = `
  SELECT p.oid::regprocedure::text AS identity, owner.rolname AS owner,
         COALESCE(array_agg(DISTINCT COALESCE(grantee.rolname::text, '${PUBLIC_GRANTEE}'))
                  FILTER (WHERE a.privilege_type = 'EXECUTE'), '{}') AS "executeGrantees"
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles owner ON owner.oid = p.proowner
   CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    LEFT JOIN pg_roles grantee ON grantee.oid = a.grantee
   WHERE p.prosecdef AND n.nspname <> ALL($1::text[])
   GROUP BY p.oid, owner.rolname
   ORDER BY 1`;

const MEMBERSHIP_SQL = `
  SELECT m.roleid::regrole::text AS role, m.member::regrole::text AS member,
         m.inherit_option AS "inheritOption", m.set_option AS "setOption"
    FROM pg_auth_members m
   ORDER BY 1, 2`;

const SCHEMA_OWNER_SQL = `
  SELECT n.nspname AS schema, r.rolname AS owner
    FROM pg_namespace n
    JOIN pg_roles r ON r.oid = n.nspowner
   WHERE n.nspname <> ALL($1::text[]) AND n.nspname NOT LIKE 'pg\\_%'
   ORDER BY 1`;

const LOGIN_SQL = `
  SELECT rolname AS role, rolsuper AS superuser
    FROM pg_roles
   WHERE rolcanlogin AND rolname LIKE $1
   ORDER BY 1`;

const SUPERUSER_SQL = `SELECT rolname AS role FROM pg_roles WHERE rolsuper ORDER BY 1`;

/** Rows of a parameterized catalog query. */
async function rows<R extends pg.QueryResultRow>(
  db: Queryable,
  sql: string,
  params: unknown[] = [],
): Promise<R[]> {
  return (await db.query<R>(sql, params)).rows;
}

/** INSERT/UPDATE/DELETE/TRUNCATE grants on tables, partitioned tables and views (ACL only, no membership). */
export function readTableWriteAcls(db: Queryable): Promise<TableWriteAcl[]> {
  return rows<TableWriteAcl>(db, TABLE_ACL_SQL, [WRITE_PRIVILEGES, SYSTEM_SCHEMAS]);
}

/** Column-level write grants from `pg_attribute.attacl`. */
export function readColumnWriteAcls(db: Queryable): Promise<ColumnWriteAcl[]> {
  return rows<ColumnWriteAcl>(db, COLUMN_ACL_SQL, [WRITE_PRIVILEGES, SYSTEM_SCHEMAS]);
}

/** RLS enabled/forced flags for every user table, plus whether it has a `user_id` column. */
export function readRlsFlags(db: Queryable): Promise<TableRlsFlags[]> {
  return rows<TableRlsFlags>(db, RLS_SQL, [SYSTEM_SCHEMAS]);
}

/** SECURITY DEFINER functions with owner and EXECUTE grantees ('PUBLIC' for oid 0). */
export function readSecurityDefinerFns(db: Queryable): Promise<SecurityDefinerFn[]> {
  return rows<SecurityDefinerFn>(db, SECURITY_DEFINER_SQL, [SYSTEM_SCHEMAS]);
}

/** Every `pg_auth_members` edge: `member` belongs to `role`. */
export function readRoleMemberships(db: Queryable): Promise<RoleMembership[]> {
  return rows<RoleMembership>(db, MEMBERSHIP_SQL);
}

/** Owner of every non-system schema. */
export function readSchemaOwners(db: Queryable): Promise<SchemaOwner[]> {
  return rows<SchemaOwner>(db, SCHEMA_OWNER_SQL, [SYSTEM_SCHEMAS]);
}

/** Roles named `magnet_*` that can log in, with their superuser flag. */
export function readMagnetLogins(db: Queryable): Promise<LoginRole[]> {
  return rows<LoginRole>(db, LOGIN_SQL, [MAGNET_LOGIN_PATTERN]);
}

/** Names of all superuser roles. */
export async function readSuperusers(db: Queryable): Promise<string[]> {
  return (await rows<{ role: string }>(db, SUPERUSER_SQL)).map((r) => r.role);
}

/** Reads the whole ownership catalog through one queryable, so a caller can run it in one transaction. */
export async function readOwnershipCatalog(db: Queryable): Promise<OwnershipCatalog> {
  return {
    tableWriteAcls: await readTableWriteAcls(db),
    columnWriteAcls: await readColumnWriteAcls(db),
    rlsFlags: await readRlsFlags(db),
    securityDefinerFns: await readSecurityDefinerFns(db),
    memberships: await readRoleMemberships(db),
    schemaOwners: await readSchemaOwners(db),
    magnetLogins: await readMagnetLogins(db),
    superusers: await readSuperusers(db),
  };
}
