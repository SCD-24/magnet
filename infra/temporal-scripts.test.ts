import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const SCHEMA = path('./temporal/schema.sh');
const INIT = path('./temporal/init.sh');

// Versioned schema dirs of the fake image. 1.10 is the latest main version, so a string compare
// (where '1.9' > '1.10') would get every case below wrong.
const MAIN_VERSIONS = ['1.0', '1.1', '1.9', '1.10'];
const VIS_VERSIONS = ['1.0', '1.1', '1.2'];
const MAIN_LATEST = '1.10';
const VIS_LATEST = '1.2';

// A stand-in `temporal-sql-tool`. Per database, in $FAKE_TEMPORAL_DIR: <db> holds the schema version
// (absent: no schema_version table), <db>.norow: no version row for this database name, <db>.tables:
// the database holds relations (what empty-check.sql detects). Its stderr lines are the ones
// temporal-sql-tool in admin-tools:1.32.2 logs for the same cases, timestamps and callers trimmed.
const FAKE_SQL_TOOL = `#!/bin/sh
d="$FAKE_TEMPORAL_DIR"
echo "$*" >> "$d/sql-calls.log"
log() { printf '2026-01-01T00:00:00.000Z\\t\\033[%sm%s\\033[0m\\t%s\\n' "$1" "$2" "$3" >&2; }
if [ -f "$d/sql-down" ]; then
  log 31 ERROR 'sql handle: unable to refresh database connection pool\t{"error": "pq: password authentication failed for user \\"temporal\\" (28P01)"}'
  exit 1
fi
db="$2"; cmd="$3"; shift 3
target=""; dir=""; file=""; nover=""
while [ $# -gt 0 ]; do
  case "$1" in
    -v) target="$2"; shift 2 ;; -d) dir="$2"; shift 2 ;; -f) file="$2"; shift 2 ;;
    --disable-versioning) nover=1; shift ;; *) shift ;;
  esac
done
f="$d/$db"
case "$cmd" in
  setup-schema)
    if [ -n "$file" ]; then
      [ -n "$nover" ] || { echo "unexpected: -f without --disable-versioning" >&2; exit 3; }
      [ -r "$file" ] || { log 31 ERROR "Unable to setup SQL schema.\\t{\\"error\\": \\"error reading file $file: open $file: no such file or directory\\"}"; exit 1; }
      log 35 DEBUG "Executing statement: $(cat "$file")"
      [ -f "$f.tables" ] && { log 31 ERROR 'Unable to setup SQL schema.\t{"error": "pq: temporal-schema: database is not empty (P0001)"}'; exit 1; }
      exit 0
    fi
    touch "$f.tables"
    if [ -f "$f" ]; then
      log 35 DEBUG "Current database schema version $(cat "$f") is greater than initial schema version $target. Skip version upgrade"
    else
      echo "$target" > "$f"
    fi ;;
  update-schema)
    [ -n "$target" ] && [ -f "$f.norow" ] && { log 31 ERROR 'Unable to update SQL schema.\t{"error": "error reading current schema version:sql: no rows in result set"}'; exit 1; }
    if [ ! -f "$f" ]; then
      log 31 ERROR 'Unable to update SQL schema.\t{"error": "error reading current schema version:pq: relation \\"schema_version\\" does not exist at column 26 (42P01)"}'
      exit 1
    fi
    cur=$(cat "$f")
    if [ -n "$target" ]; then
      if [ "$cur" = "$target" ]; then
        log 33 WARN "Start version '$cur' is equal to end version '$target'. Returning empty version list"
        exit 0
      fi
      log 31 ERROR "Unable to update SQL schema.\\t{\\"error\\": \\"error listing schema dir:start version '$cur' must be less than end version '$target'\\"}"
      exit 1
    fi
    [ -f "$d/update-fails" ] && { log 31 ERROR 'Unable to update SQL schema.'; exit 1; }
    ls "$dir" | sed 's/^v//' | sort -t . -k 1,1n -k 2,2n | tail -n 1 > "$f" ;;
  *) echo "unexpected: $cmd" >&2; exit 3 ;;
esac
`;

const FAKE_NC = `#!/bin/sh
[ -f "$FAKE_TEMPORAL_DIR/pg-down" ] && exit 1
exit 0
`;

// A stand-in `temporal` CLI; the namespace exists when $FAKE_TEMPORAL_DIR/ns exists. The create
// error is the one the real CLI prints for a duplicate namespace.
const FAKE_TEMPORAL = `#!/bin/sh
d="$FAKE_TEMPORAL_DIR"
echo "$*" >> "$d/cli-calls.log"
case "$1 $2 $3" in
  "operator cluster health")
    [ -f "$d/server-down" ] && { echo "Error: connection refused" >&2; exit 1; }
    if [ -f "$d/not-serving" ]; then echo NOT_SERVING; else echo SERVING; fi ;;
  "operator namespace describe")
    if [ -f "$d/ns" ] && [ ! -f "$d/describe-flaky" ]; then echo "NamespaceInfo.Name default"; exit 0; fi
    echo "Error: unable to describe namespace" >&2; exit 1 ;;
  "operator namespace create")
    if [ -f "$d/ns" ]; then
      echo 'Error: unable to create namespace default: Namespace "default" already exists' >&2; exit 1
    fi
    [ -f "$d/other-exists" ] && { echo 'Error: unable to create namespace default: Namespace "default-archive" already exists' >&2; exit 1; }
    [ -f "$d/create-fails" ] && { echo "Error: unable to create namespace default: unavailable" >&2; exit 1; }
    echo "$*" > "$d/ns"
    echo "Namespace default successfully registered." ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`;

let work: string;
let state: string;
let env: Record<string, string>;

const run = (script: string, extra: Record<string, string> = {}) =>
  spawnSync('sh', [script], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 });
const lines = (file: string): string[] => {
  const full = join(state, file);
  return existsSync(full) ? readFileSync(full, 'utf8').split('\n').filter(Boolean) : [];
};
// Calls other than the read-only probes: version (`update-schema ... -v 0.0`) and emptiness
// (`setup-schema --disable-versioning -f .../empty-check.sql`).
const READ_ONLY_PROBE =
  / (update-schema -d \S+ -v 0\.0|setup-schema --disable-versioning -f \S+\/empty-check\.sql)$/;
const schemaChanges = (): string[] =>
  lines('sql-calls.log').filter((c) => !READ_ONLY_PROBE.test(c));
const version = (db: string): string | undefined => {
  const file = join(state, db);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined;
};
// A database at a schema version also holds Temporal's tables.
const setVersions = (main: string, vis: string) => {
  for (const [db, v] of Object.entries({ temporal: main, temporal_visibility: vis })) {
    writeFileSync(join(state, db), `${v}\n`);
    writeFileSync(join(state, `${db}.tables`), '');
  }
};
const touch = (file: string) => writeFileSync(join(state, file), '');
// The probe outputs that carry no readable version, per database: [label, files to create].
const NO_VERSION_STATES: [string, (db: string) => void][] = [
  ['no schema_version table', () => {}],
  ['no version row for this database name', (db) => touch(`${db}.norow`)],
  ['version 0.0', (db) => writeFileSync(join(state, db), '0.0\n')],
];
const install = (name: string, body: string) => {
  writeFileSync(join(work, 'bin', name), body);
  chmodSync(join(work, 'bin', name), 0o755);
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'temporal-scripts-'));
  state = join(work, 'state');
  mkdirSync(state);
  mkdirSync(join(work, 'bin'));
  install('temporal-sql-tool', FAKE_SQL_TOOL);
  install('nc', FAKE_NC);
  install('temporal', FAKE_TEMPORAL);
  for (const [sub, versions] of [
    ['temporal', MAIN_VERSIONS],
    ['visibility', VIS_VERSIONS],
  ] as const) {
    for (const v of versions)
      mkdirSync(join(work, 'schema', sub, 'versioned', `v${v}`), { recursive: true });
  }
  env = {
    PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`,
    FAKE_TEMPORAL_DIR: state,
    SQL_HOST: 'postgres',
    SQL_PORT: '5432',
    SQL_PASSWORD: 'dummy-password',
    DBNAME: 'temporal',
    VISIBILITY_DBNAME: 'temporal_visibility',
    TEMPORAL_SCHEMA_ROOT: join(work, 'schema'),
    TEMPORAL_SCHEMA_TRIES: '2',
    TEMPORAL_SCHEMA_SLEEP: '0',
    TEMPORAL_ADDRESS: 'temporal:7233',
    TEMPORAL_NAMESPACE: 'default',
    TEMPORAL_NAMESPACE_RETENTION: '24h',
    TEMPORAL_INIT_TRIES: '2',
    TEMPORAL_INIT_SLEEP: '0',
  };
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('infra/temporal/schema.sh', () => {
  it('sets up a fresh database and updates it to the latest version', () => {
    const res = run(SCHEMA);
    expect(res.status, res.stderr).toBe(0);
    expect(version('temporal')).toBe(MAIN_LATEST);
    expect(version('temporal_visibility')).toBe(VIS_LATEST);
    expect(schemaChanges().filter((c) => c.includes('setup-schema -v 0.0'))).toHaveLength(2);
  });

  it.each(NO_VERSION_STATES)('sets up an empty database whose probe reports %s', (_, arrange) => {
    for (const db of ['temporal', 'temporal_visibility']) arrange(db);
    const res = run(SCHEMA);
    expect(res.status, res.stderr).toBe(0);
    expect(version('temporal')).toBe(MAIN_LATEST);
    expect(version('temporal_visibility')).toBe(VIS_LATEST);
    expect(lines('sql-calls.log').filter((c) => c.includes('empty-check.sql'))).toHaveLength(2);
  });

  it.each(NO_VERSION_STATES)(
    'refuses a database with tables whose probe reports %s, even with the opt-in',
    (_, arrange) => {
      arrange('temporal_visibility'); // main is empty and fresh: it must not be set up either
      touch('temporal_visibility.tables');
      for (const extra of [{}, { TEMPORAL_SCHEMA_ALLOW_UPDATE: 'true' }]) {
        const res = run(SCHEMA, extra);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('database temporal_visibility: it has tables');
        expect(res.stderr).toContain('cannot be classified safely');
      }
      expect(schemaChanges()).toEqual([]);
      expect(version('temporal')).toBeUndefined();
    },
  );

  it('fails closed when the emptiness check cannot run', () => {
    const copy = join(work, 'schema.sh'); // without empty-check.sql beside it
    writeFileSync(copy, readFileSync(SCHEMA, 'utf8'));
    const res = run(copy);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('temporal: cannot check whether the database is empty');
    expect(schemaChanges()).toEqual([]);
  });

  it('is a no-op when both schemas are already at the latest version', () => {
    setVersions(MAIN_LATEST, VIS_LATEST);
    const res = run(SCHEMA);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('already at the latest version');
    expect(schemaChanges()).toEqual([]);
  });

  it('refuses an older schema, names both versions and changes neither database', () => {
    setVersions('1.9', VIS_LATEST);
    const res = run(SCHEMA);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('database temporal from schema version 1.9 to 1.10');
    expect(res.stderr).toContain('one server minor version at a time');
    expect(res.stderr).toContain('TEMPORAL_SCHEMA_ALLOW_UPDATE=true');
    expect(res.stderr).toContain('interrupted');
    expect(schemaChanges()).toEqual([]);
    expect(version('temporal')).toBe('1.9');
  });

  it('checks both databases before changing either', () => {
    writeFileSync(join(state, 'temporal_visibility'), '1.1\n'); // main fresh, visibility behind
    const res = run(SCHEMA);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('database temporal_visibility from schema version 1.1 to 1.2');
    expect(schemaChanges()).toEqual([]);
    expect(version('temporal')).toBeUndefined();
  });

  it('updates an older schema when TEMPORAL_SCHEMA_ALLOW_UPDATE=true', () => {
    setVersions('1.9', '1.1');
    const res = run(SCHEMA, { TEMPORAL_SCHEMA_ALLOW_UPDATE: 'true' });
    expect(res.status, res.stderr).toBe(0);
    expect(version('temporal')).toBe(MAIN_LATEST);
    expect(version('temporal_visibility')).toBe(VIS_LATEST);
    expect(schemaChanges().some((c) => c.includes('setup-schema'))).toBe(false);
  });

  it('only accepts the exact value true as the opt-in', () => {
    setVersions('1.9', VIS_LATEST);
    expect(run(SCHEMA, { TEMPORAL_SCHEMA_ALLOW_UPDATE: '1' }).status).toBe(1);
    expect(version('temporal')).toBe('1.9');
  });

  it('refuses a schema newer than the image ships, even with the opt-in', () => {
    setVersions('1.11', VIS_LATEST);
    const res = run(SCHEMA, { TEMPORAL_SCHEMA_ALLOW_UPDATE: 'true' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('schema version 1.11 is newer');
    expect(schemaChanges()).toEqual([]);
  });

  it('fails closed when the current version cannot be read', () => {
    writeFileSync(join(state, 'sql-down'), '');
    const res = run(SCHEMA);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('temporal: cannot read the current schema version');
    expect(res.stderr).not.toContain('dummy-password');
    expect(schemaChanges()).toEqual([]);
  });

  it.each(['1.2.3', 'abc', '', '1.', '.1', '1..2'])('fails closed on the version %j', (bad) => {
    setVersions(bad, VIS_LATEST);
    const res = run(SCHEMA, { TEMPORAL_SCHEMA_ALLOW_UPDATE: 'true' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`'${bad}' is not a numeric X.Y schema version`);
    expect(schemaChanges()).toEqual([]);
  });

  it('fails when an update step fails', () => {
    writeFileSync(join(state, 'update-fails'), '');
    const res = run(SCHEMA);
    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toContain('schemas are at the latest version');
  });

  it('fails when postgres never becomes reachable', () => {
    writeFileSync(join(state, 'pg-down'), '');
    const res = run(SCHEMA);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('did not become reachable');
    expect(lines('sql-calls.log')).toEqual([]);
  });
});

describe('infra/temporal/init.sh', () => {
  const creates = (): string[] =>
    lines('cli-calls.log').filter((c) => c.startsWith('operator namespace create'));

  it('creates a missing namespace with the configured retention', () => {
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain('--namespace default');
    expect(creates()[0]).toContain('--retention 24h');
  });

  it('leaves an existing namespace unchanged', () => {
    writeFileSync(join(state, 'ns'), '');
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('already exists; leaving it unchanged');
    expect(creates()).toEqual([]);
  });

  it('succeeds when describe fails but create reports the namespace already exists', () => {
    writeFileSync(join(state, 'ns'), '');
    writeFileSync(join(state, 'describe-flaky'), '');
    const res = run(INIT);
    expect(res.status, res.stderr).toBe(0);
    expect(creates()).toHaveLength(1);
    expect(res.stdout).toContain('namespace default is ready');
  });

  // [case, fake state file, expected stderr]
  it.each([
    ['a different namespace "already exists"', 'other-exists', 'creating namespace default failed'],
    ['any other create error', 'create-fails', 'creating namespace default failed'],
    ['the server never reporting SERVING', 'server-down', 'did not report SERVING'],
    ['NOT_SERVING (not taken as serving)', 'not-serving', 'did not report SERVING'],
  ])('fails on %s', (_, flag, message) => {
    touch(flag);
    const res = run(INIT);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
    expect(res.stdout).not.toContain('is ready');
  });
});

describe('temporal scripts', () => {
  // [variable, value, script, fake state file that keeps it retrying]
  it.each([
    ['TEMPORAL_SCHEMA_TRIES', 'abc', SCHEMA, 'pg-down'],
    ['TEMPORAL_SCHEMA_TRIES', '0', SCHEMA, 'pg-down'],
    ['TEMPORAL_SCHEMA_TRIES', '-1', SCHEMA, 'pg-down'],
    ['TEMPORAL_SCHEMA_TRIES', '1.5', SCHEMA, 'pg-down'],
    ['TEMPORAL_SCHEMA_SLEEP', 'x', SCHEMA, 'pg-down'],
    ['TEMPORAL_SCHEMA_SLEEP', '-1', SCHEMA, 'pg-down'],
    ['TEMPORAL_INIT_TRIES', 'abc', INIT, 'server-down'],
    ['TEMPORAL_INIT_TRIES', '0', INIT, 'server-down'],
    ['TEMPORAL_INIT_SLEEP', 'x', INIT, 'server-down'],
  ])('rejects %s=%j', (name, value, script, flag) => {
    touch(flag);
    const res = run(script, { [name]: value });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${name} must be an integer`);
  });

  it('are valid POSIX sh', () => {
    for (const script of [SCHEMA, INIT]) {
      const res = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
      expect(res.status, `${script}: ${res.stderr}`).toBe(0);
    }
  });

  it('schema.sh checks every failing $(...) explicitly: busybox sh skips set -e inside it', () => {
    // busybox sh (admin-tools) turns set -e off inside $(...): a function run there keeps going after
    // a failed command, so its caller sees only its last status. The host `sh` here (bash in POSIX
    // mode) keeps set -e on inside $(...) and stops at the first failure, so the behaviour tests
    // above pass with or without these guards; only this check catches a missing one.
    const guarded = /\$\((plan_action|current_version|latest_version|version_cmp|dirname) /;
    const calls = readFileSync(SCHEMA, 'utf8')
      .split('\n')
      .filter((l) => guarded.test(l));
    expect(calls).toHaveLength(6);
    for (const line of calls) expect(line, line).toMatch(/^\s*\w+=\$\(.*\) \|\| exit 1$/);
  });
});
