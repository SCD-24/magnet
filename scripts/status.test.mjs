import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// deploy/status.sh (#1020): one command that says whether the Compose stack is healthy. Docker is replaced by a
// small double that answers `compose config --services` and `compose ps -a --format ...` from two files, so these
// tests check the verdict logic, the exit codes and the output, not the real Docker CLI or its output format.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const SCRIPT = readFileSync(join(repoRoot, 'deploy/status.sh'), 'utf8');

/** Services of the double: a few long-running ones and a few one-shots, as Compose names them. */
const LONG = ['postgres', 'vault', 'keycloak', 'platform-api', 'proxy'];
const ONESHOT = ['migrate', 'vault-init', 'signup-guard'];

// The double. FAKE_SERVICES_FILE: one service per line. FAKE_PS_FILE: "service|state|health|exitcode" lines.
// FAKE_CONFIG_RC / FAKE_PS_RC make that call fail; a failing `config` prints a secret on stderr.
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_CALLS"
[ "$1" = compose ] || exit 2
shift
while [ "$1" = --env-file ] || [ "$1" = -f ]; do shift 2; done
case "$1 $2" in
  "config --services")
    if [ -n "$FAKE_CONFIG_RC" ]; then
      echo 'error while interpolating: required variable MAGNET_DOMAIN is missing a value: set in .env' >&2
      echo 'TEMPORAL_PAYLOAD_KEY=CONFIG-ERROR-SECRET-MARKER-3c1d' >&2
      exit "$FAKE_CONFIG_RC"
    fi
    cat "$FAKE_SERVICES_FILE" ;;
  "ps -a")
    [ -z "$FAKE_PS_RC" ] || { echo 'Cannot connect to the Docker daemon' >&2; exit "$FAKE_PS_RC"; }
    cat "$FAKE_PS_FILE" ;;
  *) exit 2 ;;
esac
`;

describe('deploy/status.sh', () => {
  let base;
  let n = 0;
  before(() => {
    base = mkdtempSync(join(tmpdir(), 'magnet-status-test-'));
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  /** A checkout with the script, a .env and the double. ps: rows of the double; services: its service list. */
  function makeInstall({ ps, services = [...LONG, ...ONESHOT], env = true } = {}) {
    const dir = join(base, `i${n++}`);
    const repo = join(dir, 'p');
    const bin = join(dir, 'bin');
    mkdirSync(join(repo, 'deploy'), { recursive: true });
    mkdirSync(bin, { recursive: true });
    cpSync(join(repoRoot, 'deploy/status.sh'), join(repo, 'deploy/status.sh'));
    if (env)
      writeFileSync(
        join(repo, '.env'),
        'MAGNET_DOMAIN=magnet.example.com\nSECRET=SECRET-MARKER-9f2a\n',
      );
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
    chmodSync(join(bin, 'docker'), 0o755);
    const rows = ps ?? healthyRows();
    writeFileSync(join(dir, 'services'), `${services.join('\n')}\n`);
    writeFileSync(join(dir, 'ps'), rows.length ? `${rows.join('\n')}\n` : '');
    const calls = join(dir, 'calls.log');
    writeFileSync(calls, '');
    return {
      repo,
      calls,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_SERVICES_FILE: join(dir, 'services'),
        FAKE_PS_FILE: join(dir, 'ps'),
        FAKE_CALLS: calls,
        MAGNET_STATUS_POLL_S: '1',
      },
    };
  }
  const healthyRows = () => [
    'postgres|running|healthy|0',
    'vault|running|healthy|0',
    'keycloak|running||0',
    'platform-api|running||0',
    'proxy|running||0',
    'migrate|exited||0',
    'vault-init|exited||0',
    'signup-guard|exited||0',
  ];
  const run = (inst, args = [], extra = {}) =>
    spawnSync('bash', [join(inst.repo, 'deploy/status.sh'), ...args], {
      env: { ...inst.env, ...extra },
      encoding: 'utf8',
      input: '',
    });
  const withRow = (rows, service, row) => rows.map((r) => (r.startsWith(`${service}|`) ? row : r));

  test('a healthy stack exits 0 and says so', () => {
    const r = run(makeInstall());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /status: healthy: all 8 services/);
    assert.match(r.stdout, /OK\s+postgres\s+running \(healthy\)/);
    assert.match(r.stdout, /OK\s+keycloak\s+running \(no healthcheck\)/);
    assert.match(r.stdout, /OK\s+migrate\s+exited 0/);
    assert.doesNotMatch(r.stdout + r.stderr, /FAIL/);
  });

  test('uses the installer flags and reads containers of every state (ps -a)', () => {
    const inst = makeInstall();
    run(inst);
    const calls = readFileSync(inst.calls, 'utf8');
    assert.match(
      calls,
      /compose --env-file \.env --env-file deploy\/compose\/production\.env -f docker-compose\.yml -f deploy\/compose\/proxy\.yml config --services/,
    );
    assert.match(calls, /compose .* ps -a --format/);
    assert.doesNotMatch(calls, /\b(up|down|stop|start|restart|rm|logs)\b/);
  });

  for (const [name, row, expected] of [
    [
      'a service whose health is unhealthy',
      'vault|running|unhealthy|0',
      /FAIL\s+vault\s+running but health is unhealthy/,
    ],
    [
      'a service still starting',
      'vault|running|starting|0',
      /FAIL\s+vault\s+running but health is starting/,
    ],
    [
      'a long-running service that exited',
      'platform-api|exited||137',
      /FAIL\s+platform-api\s+exited with code 137, should be running/,
    ],
    [
      'a long-running service that is restarting',
      'keycloak|restarting||1',
      /FAIL\s+keycloak\s+restarting, should be running/,
    ],
    ['a one-shot that exited non-zero', 'migrate|exited||1', /FAIL\s+migrate\s+exited with code 1/],
    [
      'a one-shot that is still running',
      'vault-init|running||0',
      /FAIL\s+vault-init\s+one-shot is running, not finished/,
    ],
    [
      'a one-shot that was only created',
      'signup-guard|created||0',
      /FAIL\s+signup-guard\s+one-shot is created, not finished/,
    ],
  ]) {
    test(`${name} fails the check, names it and exits 1`, () => {
      const inst = makeInstall({ ps: withRow(healthyRows(), row.split('|')[0], row) });
      const r = run(inst);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, expected);
      assert.match(r.stderr, /NOT healthy: 1 of 8 services failed/);
      assert.doesNotMatch(r.stdout, /status: healthy/);
      // The failure ends with the command that reads the log of the failed service (#1020, wording finding 10).
      assert.match(
        r.stderr,
        new RegExp(
          `docker compose --env-file \\.env --env-file deploy/compose/production\\.env -f docker-compose\\.yml -f deploy/compose/proxy\\.yml logs --tail 50 ${row.split('|')[0]}\\n`,
        ),
      );
    });
  }

  test('a service with no container fails, long-running and one-shot alike', () => {
    const rows = healthyRows().filter((r) => !/^(proxy|migrate)\|/.test(r));
    const r = run(makeInstall({ ps: rows }));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL\s+proxy\s+no container/);
    assert.match(r.stdout, /FAIL\s+migrate\s+no container/);
    assert.match(r.stderr, /2 of 8 services failed/);
  });

  test('a service that Compose does not list (an inactive profile) is not required', () => {
    const inst = makeInstall({ services: [...LONG, ...ONESHOT] });
    const rows = [...healthyRows(), 'temporal-ui|exited||1', 'channel-gateway|exited||1'];
    writeFileSync(join(inst.repo, '..', 'ps'), `${rows.join('\n')}\n`);
    const r = run(inst);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /temporal-ui|channel-gateway/);
  });

  test('seed-agent (profile tools, run with --rm) with no container is OK; a container that exists is judged', () => {
    const services = [...LONG, ...ONESHOT, 'seed-agent'];
    const ok = run(makeInstall({ services }));
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /OK\s+seed-agent\s+no container \(started on demand/);
    // No container means the last --rm run was not checked: the summary must not count it as exit code 0.
    assert.match(
      ok.stdout,
      /status: healthy: 8 of 9 services .*; 1 on-demand service\(s\) have no container, so their last run was not checked/,
    );
    assert.doesNotMatch(ok.stdout, /healthy: all 9 services/);
    const ran = run(makeInstall({ services, ps: [...healthyRows(), 'seed-agent|exited||0'] }));
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /status: healthy: all 9 services/);
    const failed = run(makeInstall({ services, ps: [...healthyRows(), 'seed-agent|exited||1'] }));
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /FAIL\s+seed-agent\s+exited with code 1/);
    const running = run(makeInstall({ services, ps: [...healthyRows(), 'seed-agent|running||0'] }));
    assert.equal(running.status, 1);
    assert.match(running.stdout, /FAIL\s+seed-agent\s+one-shot is running/);
  });

  test('only on-demand services are excused from having a container, and they are one-shots', () => {
    const onDemand = SCRIPT.match(/ONDEMAND=\(([^)]*)\)/s)[1]
      .split(/\s+/)
      .filter(Boolean);
    const oneShots = SCRIPT.match(/ONESHOTS=\(([^)]*)\)/s)[1]
      .split(/\s+/)
      .filter(Boolean);
    assert.deepEqual(onDemand, ['seed-agent']);
    for (const s of onDemand) assert.ok(oneShots.includes(s), `${s} is not in ONESHOTS`);
  });

  test('an empty ps (nothing was started) fails every service', () => {
    const r = run(makeInstall({ ps: [] }));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /8 of 8 services failed/);
  });

  test('one failing container among several of a service is enough', () => {
    const rows = [...healthyRows(), 'migrate|exited||2'];
    const r = run(makeInstall({ ps: rows }));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /1 of 8 services failed/);
    assert.match(r.stdout, /OK\s+migrate\s+exited 0/);
    assert.match(r.stdout, /FAIL\s+migrate\s+exited with code 2/);
  });

  test('--wait gives up after the time and exits 1; with --wait 0 it checks once', () => {
    const rows = withRow(healthyRows(), 'vault', 'vault|running|starting|0');
    const inst = makeInstall({ ps: rows });
    const t0 = Date.now();
    const r = run(inst, ['--wait', '2']);
    assert.equal(r.status, 1);
    assert.ok(Date.now() - t0 >= 1500, 'it waited');
    const rounds = readFileSync(inst.calls, 'utf8')
      .split('\n')
      .filter((c) => / ps -a /.test(c)).length;
    assert.ok(rounds >= 2, `rounds: ${rounds}`);
    const once = makeInstall({ ps: rows });
    run(once, ['--wait=0']);
    assert.equal(
      readFileSync(once.calls, 'utf8')
        .split('\n')
        .filter((c) => / ps -a /.test(c)).length,
      1,
    );
  });

  test('--wait returns 0 as soon as the stack turns healthy', () => {
    const rows = withRow(healthyRows(), 'vault', 'vault|running|starting|0');
    const inst = makeInstall({ ps: rows });
    // The double reads its ps file on every call: turn vault healthy after the first round.
    const psFile = inst.env.FAKE_PS_FILE;
    const flip = join(inst.repo, '..', 'bin', 'docker');
    writeFileSync(
      flip,
      readFileSync(flip, 'utf8').replace(
        '"ps -a")',
        `"ps -a")\n    [ "$(wc -l < "$FAKE_CALLS")" -lt 4 ] || cp "${psFile}.ok" "${psFile}"`,
      ),
    );
    writeFileSync(`${psFile}.ok`, `${healthyRows().join('\n')}\n`);
    const r = run(inst, ['--wait', '20']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /status: healthy/);
    assert.doesNotMatch(r.stdout, /FAIL/);
  });

  test('exit 2, not 1, when it cannot tell: no .env, no docker, Compose cannot read the config, ps fails', () => {
    const noEnv = run(makeInstall({ env: false }));
    assert.equal(noEnv.status, 2);
    assert.match(noEnv.stderr, /no \.env/);

    const inst = makeInstall();
    const noDocker = run(inst, [], { PATH: '/nonexistent-dir:/usr/bin:/bin' });
    // /usr/bin may hold a real docker on the test host: only assert when there is none.
    if (spawnSync('sh', ['-c', 'PATH=/usr/bin:/bin command -v docker']).status !== 0) {
      assert.equal(noDocker.status, 2);
      assert.match(noDocker.stderr, /docker is not installed/);
    }

    const cfg = run(makeInstall(), [], { FAKE_CONFIG_RC: '1' });
    assert.equal(cfg.status, 2);
    assert.match(cfg.stderr, /required variable MAGNET_DOMAIN is missing/);
    assert.match(cfg.stderr, /cannot read the configuration/);

    const ps = run(makeInstall(), [], { FAKE_PS_RC: '1' });
    assert.equal(ps.status, 2);
    assert.match(ps.stderr, /docker compose ps failed/);
  });

  test('never prints a secret: not from .env, not from a failing config', () => {
    const cfg = run(makeInstall(), [], { FAKE_CONFIG_RC: '1' });
    const bad = run(makeInstall({ ps: withRow(healthyRows(), 'vault', 'vault|exited||1') }));
    for (const r of [cfg, bad]) {
      assert.doesNotMatch(r.stdout + r.stderr, /SECRET-MARKER|CONFIG-ERROR/);
    }
  });

  test('--light adds deploy/compose/light.yml to the Compose call; without it the flags are unchanged (#1017)', () => {
    const light = makeInstall();
    const r = run(light, ['--light']);
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(light.calls, 'utf8');
    assert.match(
      calls,
      /compose --env-file \.env --env-file deploy\/compose\/production\.env -f docker-compose\.yml -f deploy\/compose\/proxy\.yml -f deploy\/compose\/light\.yml config --services/,
    );
    assert.match(calls, /light\.yml ps -a --format/);
    const plain = makeInstall();
    run(plain);
    assert.doesNotMatch(readFileSync(plain.calls, 'utf8'), /light\.yml/);
  });

  test('--light combines with --wait in either order and still exits 2 on a bad value', () => {
    for (const args of [
      ['--light', '--wait', '0'],
      ['--wait=0', '--light'],
    ]) {
      const inst = makeInstall();
      const r = run(inst, args);
      assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr);
      assert.match(readFileSync(inst.calls, 'utf8'), /light\.yml config --services/);
    }
    const bad = makeInstall();
    assert.equal(run(bad, ['--light', '--wait', 'x']).status, 2);
    assert.equal(readFileSync(bad.calls, 'utf8'), '');
  });

  test('bad arguments exit 2 before docker is called', () => {
    for (const args of [
      ['--wait'],
      ['--wait', 'x'],
      ['--wait', '3601'],
      ['--wait', '-1'],
      ['--now'],
      ['extra'],
    ]) {
      const inst = makeInstall();
      const r = run(inst, args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.equal(readFileSync(inst.calls, 'utf8'), '', args.join(' '));
    }
  });

  test('control characters in docker output do not reach the terminal', () => {
    const rows = withRow(healthyRows(), 'vault', 'vault|running|\u001b[31mevil|0');
    const r = run(makeInstall({ ps: rows }));
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout + r.stderr, /\u001b/);
  });

  test('ONESHOTS is exactly the services with restart: no in the Compose files', () => {
    const oneShots = SCRIPT.match(/ONESHOTS=\(([^)]*)\)/s)[1]
      .split(/\s+/)
      .filter(Boolean)
      .sort();
    const found = [];
    for (const f of [
      'docker-compose.yml',
      'deploy/compose/proxy.yml',
      'deploy/compose/services.generated.yml',
    ]) {
      let inServices = false;
      let service = '';
      for (const line of readFileSync(join(repoRoot, f), 'utf8').split('\n')) {
        if (/^services:/.test(line)) inServices = true;
        else if (/^[a-z]/.test(line)) inServices = false;
        const m = /^ {2}([a-z0-9-]+):\s*$/.exec(line);
        if (inServices && m) service = m[1];
        if (inServices && /^ {4}restart:\s*'no'\s*$/.test(line)) found.push(service);
      }
    }
    assert.deepEqual(oneShots, [...new Set(found)].sort());
  });
});
