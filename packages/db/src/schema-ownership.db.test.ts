import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { dbUrl, lockMigrationDdl } from './__fixtures__/db.js';
import {
  readOwnershipCatalog,
  type OwnershipCatalog as Cat,
} from './__fixtures__/schema-ownership-catalog.js';
import {
  ALL_TABLES,
  MIGRATOR_PLACEHOLDER,
  loadSchemaOwnership,
  parseSchemaOwnership,
  type SchemaOwnershipSpec,
} from './__fixtures__/schema-ownership-spec.js';

interface Ctx {
  spec: SchemaOwnershipSpec;
  cat: Cat;
  /** `current_user`: the value of the yaml's `$migrator`. */
  migrator: string;
  roles: ReadonlySet<string>;
}

interface Grant {
  schema: string;
  table: string;
  column?: string | undefined;
  role: string;
  priv: string;
}

const PUBLIC = 'PUBLIC';
const WRITE_ALL_DATA = 'pg_write_all_data';
const BOOTSTRAP_HINT = 'run infra/postgres/init/01-databases.sh';

const resolve = (ctx: Ctx, name: string): string =>
  name === MIGRATOR_PLACEHOLDER ? ctx.migrator : name;
const where = (g: Pick<Grant, 'schema' | 'table' | 'column'>): string =>
  [g.schema, g.table, g.column].filter(Boolean).join('.');
const grantKey = (g: Grant): string => `${where(g)}|${g.role}|${g.priv}`;
const sorted = (list: Iterable<string>): string[] => [...new Set(list)].sort();
const setDiff = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x));

const catalogTables = (cat: Cat): Set<string> =>
  new Set([...cat.rlsFlags, ...cat.tableWriteAcls].map((t) => `${t.schema}.${t.table}`));

/** Every role the yaml names: logins, memberships, schema owners, writers, function owners and grantees. */
function yamlRoles(ctx: Ctx): string[] {
  const named = Object.entries(ctx.spec.logins).flatMap(([login, l]) => [login, ...l.memberOf]);
  for (const s of Object.values(ctx.spec.schemas)) {
    named.push(s.owner, ...Object.keys(s.writers));
    for (const d of Object.values(s.securityDefiner ?? {})) named.push(d.owner, ...d.execute);
  }
  return sorted(named.map((r) => resolve(ctx, r))).filter((r) => r !== PUBLIC);
}

/** Every write grant the yaml declares, with `*` expanded to the tables of the schema. */
function specGrants(ctx: Ctx): Grant[] {
  const out: Grant[] = [];
  for (const [schema, s] of Object.entries(ctx.spec.schemas)) {
    const all = ctx.cat.tableWriteAcls.filter((a) => a.schema === schema).map((a) => a.table);
    for (const [writer, w] of Object.entries(s.writers)) {
      const role = resolve(ctx, writer);
      const add = (table: string, privs: string[], column?: string): void => {
        for (const priv of privs) out.push({ schema, table, column, role, priv });
      };
      for (const [table, privs] of Object.entries(w.tables)) {
        (table === ALL_TABLES ? sorted(all) : [table]).forEach((t) => add(t, privs));
      }
      for (const [table, cols] of Object.entries(w.columns ?? {})) {
        Object.entries(cols).forEach(([column, privs]) => add(table, privs, column));
      }
    }
  }
  return out;
}

/** Every write grant in the catalog's ACLs (direct grants only), with the table owner. */
function catalogGrants(cat: Cat): (Grant & { owner: string })[] {
  return [...cat.tableWriteAcls, ...cat.columnWriteAcls].map((a) => ({
    ...{ schema: a.schema, table: a.table, role: a.grantee, priv: a.privilege, owner: a.owner },
    column: (a as { column?: string }).column,
  }));
}

/** Class 1: a write grant to anyone but the owner and migrator that the yaml does not list. */
function checkUnlistedWriters(ctx: Ctx): string[] {
  const listed = new Set(specGrants(ctx).map(grantKey));
  return catalogGrants(ctx.cat)
    .filter((g) => g.role !== g.owner && g.role !== ctx.migrator && !listed.has(grantKey(g)))
    .map((g) => `${where(g)}: ${g.priv} is granted to ${g.role}, not listed in the yaml`);
}

/** Class 2: a user_id table without ENABLE and FORCE RLS that is not exempt. */
function checkRls(ctx: Ctx): string[] {
  const exempt = Object.entries(ctx.spec.schemas).flatMap(([s, v]) =>
    Object.keys(v.rlsExempt ?? {}).map((t) => `${s}.${t}`),
  );
  return ctx.cat.rlsFlags
    .filter((t) => t.hasUserId && !(t.rowSecurity && t.forceRowSecurity))
    .filter((t) => !exempt.includes(`${t.schema}.${t.table}`))
    .map(
      (t) => `${t.schema}.${t.table}: has user_id, lacks ENABLE and FORCE RLS, not in rlsExempt`,
    );
}

/** Class 3: SECURITY DEFINER functions that are unlisted or differ in owner or EXECUTE grantees. */
function checkSecurityDefiners(ctx: Ctx): string[] {
  const declared = new Map(
    Object.values(ctx.spec.schemas).flatMap((s) => Object.entries(s.securityDefiner ?? {})),
  );
  const out: string[] = [];
  for (const fn of ctx.cat.securityDefinerFns) {
    const d = declared.get(fn.identity);
    if (!d) {
      out.push(`${fn.identity}: SECURITY DEFINER (owner ${fn.owner}), not listed in the yaml`);
      continue;
    }
    if (fn.owner !== resolve(ctx, d.owner)) {
      out.push(`${fn.identity}: owner is ${fn.owner}, yaml says ${d.owner}`);
    }
    const want = sorted(d.execute.map((r) => resolve(ctx, r)));
    const have = sorted(fn.executeGrantees);
    if (want.join() !== have.join()) {
      out.push(`${fn.identity}: EXECUTE is [${have.join(', ')}], yaml says [${want.join(', ')}]`);
    }
  }
  return out;
}

/** Class 4: yaml schemas, owners, tables, functions and exemptions the catalog lacks. */
function checkMissingObjects(ctx: Ctx): string[] {
  const out: string[] = [];
  const owners = new Map(ctx.cat.schemaOwners.map((s) => [s.schema, s.owner]));
  const tables = catalogTables(ctx.cat);
  const fns = new Set(ctx.cat.securityDefinerFns.map((f) => f.identity));
  for (const [schema, s] of Object.entries(ctx.spec.schemas)) {
    const owner = owners.get(schema);
    if (owner === undefined) out.push(`schema ${schema}: in yaml but not in the catalog`);
    else if (owner !== resolve(ctx, s.owner)) {
      out.push(`schema ${schema}: owner is ${owner}, yaml says ${s.owner}`);
    }
    const writers = Object.values(s.writers);
    const named = writers.flatMap((w) => [
      ...Object.keys(w.tables),
      ...Object.keys(w.columns ?? {}),
    ]);
    for (const t of sorted(named).filter(
      (n) => n !== ALL_TABLES && !tables.has(`${schema}.${n}`),
    )) {
      out.push(`${schema}.${t}: in yaml but no such table in the catalog`);
    }
    for (const fn of Object.keys(s.securityDefiner ?? {}).filter((f) => !fns.has(f))) {
      out.push(`${fn}: in yaml but no such SECURITY DEFINER function in the catalog`);
    }
    for (const t of Object.keys(s.rlsExempt ?? {})) {
      const f = ctx.cat.rlsFlags.find((r) => r.schema === schema && r.table === t);
      const why = !f
        ? 'no such table in the catalog'
        : !f.hasUserId
          ? 'no longer needed, no user_id column'
          : f.rowSecurity && f.forceRowSecurity
            ? 'no longer needed, ENABLE and FORCE RLS are on'
            : '';
      if (why) out.push(`${schema}.${t}: rlsExempt entry, ${why}`);
    }
  }
  return out;
}

/** Class 4: yaml roles missing from pg_roles, and writer privileges the catalog does not grant. */
function checkYamlNamesExist(ctx: Ctx): string[] {
  const held = new Set(catalogGrants(ctx.cat).map(grantKey));
  const tables = catalogTables(ctx.cat);
  const ungranted = specGrants(ctx)
    .filter((g) => tables.has(`${g.schema}.${g.table}`) && !held.has(grantKey(g)))
    .map((g) => `${where(g)}: yaml lists ${g.priv} for ${g.role}, the catalog does not grant it`);
  const missing = yamlRoles(ctx).filter((r) => !ctx.roles.has(r));
  return [
    ...checkMissingObjects(ctx),
    ...missing.map((r) => `role ${r}: in yaml but not in pg_roles`),
    ...ungranted,
  ];
}

/** Class 5: the magnet_* login set and each login's memberships. */
function checkLogins(ctx: Ctx): string[] {
  const actual = ctx.cat.magnetLogins.map((l) => l.role);
  const wanted = Object.keys(ctx.spec.logins);
  const out = [
    ...setDiff(actual, wanted).map((l) => `login ${l}: in pg_roles, not in yaml.logins`),
    ...setDiff(wanted, actual).map((l) => `login ${l}: in yaml.logins, not in pg_roles`),
  ];
  for (const login of wanted.filter((l) => actual.includes(l))) {
    const have = sorted(ctx.cat.memberships.filter((m) => m.member === login).map((m) => m.role));
    const want = sorted(ctx.spec.logins[login]?.memberOf ?? []);
    if (have.join() !== want.join()) {
      out.push(`login ${login}: member of [${have.join(', ')}], yaml says [${want.join(', ')}]`);
    }
  }
  return out.map((line) => `${line} (${BOOTSTRAP_HINT})`);
}

/** True when `role` is, directly or through other roles, a member of `target`. */
function isMemberOf(cat: Cat, role: string, target: string, seen = new Set<string>()): boolean {
  if (role === target) return true;
  if (seen.has(role)) return false;
  seen.add(role);
  return cat.memberships.some((m) => m.member === role && isMemberOf(cat, m.role, target, seen));
}

/** Class 6: a yaml role or login that is a superuser or a member of pg_write_all_data. */
function checkPrivilegedRoles(ctx: Ctx): string[] {
  const out: string[] = [];
  for (const role of yamlRoles(ctx).filter((r) => r !== ctx.migrator)) {
    if (ctx.cat.superusers.includes(role)) out.push(`role ${role}: is a superuser`);
    if (isMemberOf(ctx.cat, role, WRITE_ALL_DATA)) {
      out.push(`role ${role}: is a member of ${WRITE_ALL_DATA}`);
    }
  }
  return out;
}

const SELF_SPEC = `
migrator: $migrator
logins:
  magnet_a: { memberOf: [a_writer], reason: r }
schemas:
  s:
    owner: s_owner
    writers:
      a_writer:
        reason: r
        tables: { t: [INSERT] }
        columns: { u: { c: [UPDATE] } }
    securityDefiner:
      's.f(text)': { owner: s_owner, execute: [s_owner, a_writer], reason: r }
    rlsExempt: { x: r }
`;

type Acl = Cat['tableWriteAcls'][number];
const acl = (table: string, grantee: string, privilege = 'INSERT'): Acl => ({
  schema: 's',
  table,
  owner: 's_owner',
  grantee,
  privilege,
});
const rls = (table: string, hasUserId: boolean, on: boolean): Cat['rlsFlags'][number] => ({
  schema: 's',
  table,
  rowSecurity: on,
  forceRowSecurity: on,
  hasUserId,
});
const FN = { identity: 's.f(text)', owner: 's_owner', executeGrantees: ['a_writer', 's_owner'] };
const edge = (role: string, member: string): Cat['memberships'][number] => ({
  role,
  member,
  inheritOption: true,
  setOption: true,
});

/** A catalog that matches SELF_SPEC exactly. */
function selfCatalog(): Cat {
  return {
    tableWriteAcls: [
      acl('t', 's_owner'),
      acl('t', 'a_writer'),
      acl('u', 's_owner'),
      acl('x', 's_owner'),
    ],
    columnWriteAcls: [{ ...acl('u', 'a_writer', 'UPDATE'), column: 'c' }],
    rlsFlags: [rls('t', true, true), rls('u', false, false), rls('x', true, false)],
    securityDefinerFns: [{ ...FN }],
    memberships: [edge('a_writer', 'magnet_a')],
    schemaOwners: [{ schema: 's', owner: 's_owner' }],
    magnetLogins: [{ role: 'magnet_a', superuser: false }],
    superusers: ['postgres'],
  };
}

/** A mutation of the clean copy: a text edit of SELF_SPEC or a change to the catalog. */
type Edit = [from: string, to: string] | ((c: Cat) => unknown);
type Case = [Edit, ...names: string[]];

/** The clean copy reports nothing; each mutated copy reports lines naming every case name. */
function expectCases(check: (ctx: Ctx) => string[], cases: Case[]): void {
  const roles = new Set(['s_owner', 'a_writer', 'magnet_a', 'postgres', 'rls_probe']);
  const ctxOf = (edit?: Edit): Ctx => {
    const cat = selfCatalog();
    if (typeof edit === 'function') edit(cat);
    const text = Array.isArray(edit) ? SELF_SPEC.replace(edit[0], edit[1]) : SELF_SPEC;
    return { spec: parseSchemaOwnership(text), cat, migrator: 'postgres', roles };
  };
  expect(check(ctxOf())).toEqual([]);
  for (const [edit, ...names] of cases) {
    const lines = check(ctxOf(edit)).join('\n');
    for (const name of names) expect(lines).toContain(name);
  }
}

describe('schema ownership checks (mutated spec and catalog, no database)', () => {
  it('class 1 names the table or column and the unlisted grantee', () => {
    const col = { ...acl('u', 'rls_probe', 'UPDATE'), column: 'd' };
    expectCases(checkUnlistedWriters, [
      [(c) => c.tableWriteAcls.push(acl('t', 'rls_probe')), 's.t', 'rls_probe'],
      [(c) => c.columnWriteAcls.push(col), 's.u.d', 'rls_probe'],
    ]);
  });

  it('class 2 names a user_id table without ENABLE and FORCE RLS', () => {
    const unforced = [{ ...rls('t', true, true), forceRowSecurity: false }, rls('x', true, false)];
    expectCases(checkRls, [[(c) => (c.rlsFlags = unforced), 's.t']]);
  });

  it('class 3 names an unlisted function, a wrong owner and a PUBLIC grantee', () => {
    const set = (fn: Partial<typeof FN>) => (c: Cat) => (c.securityDefinerFns = [{ ...FN, ...fn }]);
    expectCases(checkSecurityDefiners, [
      [(c) => c.securityDefinerFns.push({ ...FN, identity: 's.g()' }), 's.g()'],
      [set({ owner: 'other' }), 's.f(text)', 'other'],
      [set({ executeGrantees: ['PUBLIC'] }), 's.f(text)', 'PUBLIC'],
    ]);
  });

  it('class 4 names a yaml schema, table, function, role, privilege or exemption the catalog lacks', () => {
    const exempt = [rls('t', true, true), rls('x', true, true)];
    expectCases(checkYamlNamesExist, [
      [['t: [INSERT]', 'ghost: [INSERT]'], 's.ghost'],
      [['t: [INSERT]', 't: [INSERT, DELETE]'], 's.t', 'DELETE', 'a_writer'],
      [['  s:\n', '  gone:\n    owner: s_owner\n    writers: {}\n  s:\n'], 'schema gone'],
      [["'s.f(text)'", "'s.h()'"], 's.h()'],
      [['a_writer:\n        reason', 'nobody:\n        reason'], 'role nobody'],
      [(c) => (c.rlsFlags = exempt), 's.x', 'rlsExempt'],
    ]);
  });

  it('class 5 names a login missing from either side and a membership that differs', () => {
    const login = { role: 'magnet_b', superuser: false };
    expectCases(checkLogins, [
      [(c) => c.magnetLogins.push(login), 'magnet_b', BOOTSTRAP_HINT],
      [(c) => (c.magnetLogins = []), 'magnet_a', BOOTSTRAP_HINT],
      [(c) => c.memberships.push(edge('extra', 'magnet_a')), 'extra', BOOTSTRAP_HINT],
    ]);
  });

  it('class 6 names a superuser role and a pg_write_all_data member', () => {
    expectCases(checkPrivilegedRoles, [
      [(c) => c.superusers.push('a_writer'), 'a_writer', 'superuser'],
      [(c) => c.memberships.push(edge(WRITE_ALL_DATA, 'a_writer')), 'a_writer', 'magnet_a'],
    ]);
  });
});

/** Reads the whole catalog, the migrator and the role list in one transaction under the migration lock. */
async function readCtx(c: pg.Client): Promise<Ctx> {
  await c.query('BEGIN');
  try {
    await lockMigrationDdl(c);
    const cat = await readOwnershipCatalog(c);
    const names = async (sql: string): Promise<string[]> =>
      (await c.query<{ n: string }>(sql)).rows.map((r) => r.n);
    const [migrator = ''] = await names('SELECT current_user AS n');
    const roles = new Set(await names('SELECT rolname AS n FROM pg_roles'));
    return { spec: loadSchemaOwnership(), cat, migrator, roles };
  } finally {
    await c.query('ROLLBACK');
  }
}

describe.skipIf(!dbUrl)('schema-ownership.yaml matches the migrated catalog (integration)', () => {
  let client: pg.Client;
  let ctx: Ctx;

  beforeAll(async () => {
    await migrate(dbUrl);
    client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    ctx = await readCtx(client);
  });

  afterAll(async () => {
    await client?.end();
  });

  const CLASSES: [string, (c: Ctx) => string[]][] = [
    ['class 1: all write grantees are listed', checkUnlistedWriters],
    ['class 2: user_id tables have forced RLS or are exempt', checkRls],
    ['class 3: SECURITY DEFINER functions match the yaml', checkSecurityDefiners],
    ['class 4: everything the yaml names exists', checkYamlNamesExist],
    ['class 5: magnet_* logins and memberships match', checkLogins],
    ['class 6: no yaml role is superuser or pg_write_all_data', checkPrivilegedRoles],
  ];

  it.each(CLASSES)('%s', (name, check) => {
    expect(check(ctx), name).toEqual([]);
  });
});
