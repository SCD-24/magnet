import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { after, describe, test } from 'node:test';
import { ADMIN_PASSWORD, ADMIN_USER, DOMAIN, makeHarness } from './install-harness.mjs';

// deploy/install.sh --create-user. The REAL script runs against a scratch repository with a fake `docker`
// whose `compose exec keycloak sh -c SCRIPT` runs the in-container script here, with a fake kcadm. So the user
// JSON, the password handling and the exit codes are exercised; Keycloak itself, `kcadm.sh` flags and the
// real container are not. Nothing here proves a user can be created on a real Keycloak.
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** A harness that already has an install (.env of --render-only), so --create-user alone finds its files. */
function installed() {
  const h = makeHarness(tmpDirs);
  const r = h.run(['--render-only', '--domain', DOMAIN]);
  assert.equal(r.status, 0, r.stderr);
  return h;
}
const EMAIL = 'First.Last@Example.com';
const TEMP_PW = /temporary password: {2}([0-9a-f]{6}-[0-9a-f]{6}-[0-9a-f]{6}-[0-9a-f]{6})\n/;
const secretsIn = (h) =>
  [...h.env().matchAll(/^[A-Z_]*(?:PASSWORD|TOKEN|KEY)=(.+)$/gm)]
    .map((m) => m[1])
    .filter((v) => v.length >= 16);

describe('install.sh --create-user (alone, on a running install)', () => {
  test('creates the user, sets a temporary password, prints it once and never the admin secrets', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL, '--name', 'Ada King Lovelace']);
    assert.equal(r.status, 0, r.stderr);
    const m = r.stdout.match(TEMP_PW);
    assert.ok(m, r.stdout);
    const pw = m[1];
    assert.equal(r.stdout.split(pw).length - 1, 1, 'the password is printed exactly once');
    assert.match(r.stdout, /username: {12}first\.last@example\.com/);
    assert.match(r.stdout, new RegExp(`https://${DOMAIN.replace(/\./g, '\\.')}/`));
    assert.match(r.stdout, /asks for a new password at the first login/);
    assert.equal(r.stderr, '');
    // The password went to kcadm as a temporary one, on stdin.
    assert.deepEqual(JSON.parse(h.kcadmStdin()), { type: 'password', value: pw, temporary: true });
    // Neither the admin password nor any .env secret is in the output.
    for (const secret of [ADMIN_PASSWORD, ...secretsIn(h)]) {
      assert.ok(!r.stdout.includes(secret), 'a secret is in stdout');
      assert.ok(!r.stderr.includes(secret), 'a secret is in stderr');
    }
  });

  test('no secret and no password is on any command line (docker or kcadm)', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL]);
    assert.equal(r.status, 0, r.stderr);
    const pw = r.stdout.match(TEMP_PW)[1];
    const argv = h.dockerLogText() + h.kcadmCalls().join('\n');
    assert.ok(!argv.includes(pw), 'the temporary password is in an argument list');
    assert.ok(!argv.includes(ADMIN_PASSWORD), 'the admin password is in an argument list');
    assert.ok(!argv.includes(ADMIN_USER) || !/--password|-p /.test(argv));
    // kcadm logs in with the password in KC_CLI_PASSWORD, not --password.
    const login = h.kcadmCalls().find((c) => c.includes('[config] [credentials]'));
    assert.ok(login);
    assert.doesNotMatch(login, /\[--password\]|\[-p\]/);
    assert.match(login, /KC_CLI_PASSWORD_SET=yes$/);
    assert.match(login, /\[--user\] \[fake-admin\]/);
  });

  test('the user is created in realm magnet, enabled, with the email as the username and the name split', () => {
    const h = installed();
    assert.equal(h.run(['--create-user', EMAIL, '--name', 'Ada King Lovelace']).status, 0);
    const create = h.kcadmCalls().find((c) => c.startsWith('KCADM [create] [users]'));
    assert.match(create, /\[-r\] \[magnet\]/);
    assert.deepEqual(h.kcadmUserJson(), {
      username: 'first.last@example.com',
      email: 'first.last@example.com',
      enabled: true,
      emailVerified: true,
      firstName: 'Ada',
      lastName: 'King Lovelace',
    });
    const reset = h.kcadmCalls().find((c) => c.includes('reset-password'));
    assert.match(reset, /\[-r\] \[magnet\]/);
    assert.match(h.dockerLogText(), /\[exec\] \[-T\] \[keycloak\] \[sh\] \[-c\]/);
  });

  test('--name is optional; the email is lower-cased', () => {
    const h = installed();
    const r = h.run([`--create-user=${EMAIL}`]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /creating user first\.last@example\.com in realm magnet/);
  });

  test('alone, a user who is not a listed admin is told the account waits for approval', () => {
    const r = installed().run(['--create-user', EMAIL]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not in MAGNET_ADMIN_EMAILS/);
    assert.match(r.stdout, /waits for approval/);
  });

  test('alone, a listed admin gets no such note (case and spaces in the list do not matter)', () => {
    const h = installed();
    const text = h.env();
    writeFileSync(h.envFile, `\nMAGNET_ADMIN_EMAILS=other@example.com, FIRST.last@Example.com\n`);
    const r = h.run(['--create-user', EMAIL]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /waits for approval/);
  });

  test('each run makes a new password', () => {
    const a = installed().run(['--create-user', 'a@example.com']).stdout.match(TEMP_PW)[1];
    const b = installed().run(['--create-user', 'a@example.com']).stdout.match(TEMP_PW)[1];
    assert.notEqual(a, b);
  });

  test('a user that already exists: says so, prints no password', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL], { FAKE_KC_EXISTS: '1' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /already exists in realm magnet; nothing was changed/);
    assert.doesNotMatch(r.stdout, /temporary password/);
    assert.equal(h.kcadmCalls().filter((c) => c.includes('reset-password')).length, 0);
  });

  test('a password that Keycloak refuses deletes the half-made user and prints no password', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL], { FAKE_KC_RESET_FAIL: '1' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /password could not be set .* deleted again/);
    assert.doesNotMatch(r.stdout, /temporary password/);
    assert.equal(h.kcadmCalls().filter((c) => c.startsWith('KCADM [delete]')).length, 1);
  });

  test('admin login refused: says what to check, creates nothing, never prints the admin password', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL], { FAKE_KC_LOGIN: 'invalid' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not log in to the Keycloak admin API/);
    assert.match(r.stderr, /deploy\/status\.sh --wait 300/);
    assert.ok(!r.stderr.includes(ADMIN_PASSWORD));
    assert.doesNotMatch(r.stdout, /temporary password/);
    assert.equal(h.kcadmCalls().filter((c) => c.includes('[create]')).length, 0);
  });

  test('Keycloak not up yet: retries until the wait is over, then gives up', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL], {
      FAKE_KC_LOGIN: 'refused',
      MAGNET_CREATE_USER_WAIT_S: '0',
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Connection refused/);
    assert.equal(h.kcadmCalls().filter((c) => c.includes('[credentials]')).length, 1);
  });

  test('the keycloak container is not running: refused with a clear message', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL], { FAKE_KEYCLOAK_DOWN: '1' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /keycloak container is not running/);
    assert.equal(h.kcadmCalls().length, 0);
  });

  test('without an install (.env) it refuses and writes nothing', () => {
    const h = makeHarness(tmpDirs);
    const r = h.run(['--create-user', EMAIL]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /there is no install here/);
    assert.equal(h.dockerCalls().length, 0);
  });

  test('a bad wait value is refused', () => {
    const r = installed().run(['--create-user', EMAIL], { MAGNET_CREATE_USER_WAIT_S: '1; id' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /must be a number of seconds/);
  });
});

describe('install.sh --create-user input validation (nothing runs)', () => {
  const badEmails = [
    '',
    'nobody',
    'a@b',
    'a@@example.com',
    'a b@example.com',
    'a@exa mple.com',
    '"a"@example.com',
    'a@example.com\nb@example.com',
    'a@example.com"}',
    '$(id)@example.com',
    'a;b@example.com',
    `${'a'.repeat(250)}@example.com`,
  ];
  for (const e of badEmails)
    test(`refuses the email ${JSON.stringify(e.slice(0, 30))}`, () => {
      const h = installed();
      const r = h.run(['--create-user', e]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /--create-user/);
      assert.equal(h.dockerCalls().length, 0);
    });

  const badNames = ['', 'a"b', 'a\\b', 'a\nb', 'a\tb', 'x'.repeat(101)];
  for (const n of badNames)
    test(`refuses the name ${JSON.stringify(n.slice(0, 20))}`, () => {
      const h = installed();
      const r = h.run(['--create-user', EMAIL, '--name', n]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /--name/);
      assert.equal(h.dockerCalls().length, 0);
    });

  test('--name without --create-user is refused', () => {
    const r = installed().run(['--name', 'Ada']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--name only goes with --create-user/);
  });

  test('--create-user needs a value', () => {
    const r = installed().run(['--create-user']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--create-user needs an email address/);
  });

  for (const flag of ['--render-only', '--verify', '--render-realm'])
    test(`--create-user cannot be combined with ${flag}`, () => {
      const r = installed().run(['--create-user', EMAIL, flag]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /needs a running stack/);
    });

  test('a name with spaces, dots and non-ASCII letters is accepted', () => {
    const h = installed();
    const r = h.run(['--create-user', EMAIL, '--name', 'Zoë O.\u2019Brien-Smith']);
    assert.equal(r.status, 0, r.stderr);
  });
});

describe('install.sh --domain ... --create-user (install, then the first user)', () => {
  const args = ['--domain', DOMAIN, '--no-kvm', '--skip-dns-check', '--create-user', EMAIL];

  test('starts the stack first, then creates the user, and the next-steps text drops the tunnel step', () => {
    const h = makeHarness(tmpDirs);
    const r = h.run(args);
    assert.equal(r.status, 0, r.stderr);
    const calls = h.dockerCalls().map((c) => c.trim());
    const up = calls.findIndex((c) => /\[up\]/.test(c));
    const exec = calls.findIndex((c) => /\[exec\]/.test(c));
    assert.ok(up >= 0 && exec > up, 'user is created after `up`');
    assert.ok(TEMP_PW.test(r.stdout), r.stdout);
    assert.match(r.stdout, /1\. The first user was created above\./);
    assert.doesNotMatch(r.stdout, /ssh -L/);
    assert.ok(r.stdout.indexOf('temporary password') < r.stdout.indexOf('install: started'));
    assert.ok(!r.stdout.includes(ADMIN_PASSWORD));
  });

  test('writes the address (lower-cased) to MAGNET_ADMIN_EMAILS in .env, so the first sign-in is approved', () => {
    const h = makeHarness(tmpDirs);
    const r = h.run(args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(h.env(), /^MAGNET_ADMIN_EMAILS=first\.last@example\.com$/m);
    assert.doesNotMatch(r.stdout, /waits for approval/);
    assert.equal(h.run(['--verify', '--domain', DOMAIN]).status, 0);
  });

  test('without --create-user .env has no MAGNET_ADMIN_EMAILS', () => {
    const h = makeHarness(tmpDirs);
    assert.equal(h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check']).status, 0);
    assert.doesNotMatch(h.env(), /MAGNET_ADMIN_EMAILS/);
  });

  test('a bad email stops before the install writes anything', () => {
    const h = makeHarness(tmpDirs);
    const r = h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check', '--create-user', 'nope']);
    assert.notEqual(r.status, 0);
    assert.equal(h.dockerCalls().length, 0);
    assert.throws(() => h.env());
  });

  test('if the user cannot be created the install exits non-zero and says how to retry', () => {
    const h = makeHarness(tmpDirs);
    const r = h.run(args, { FAKE_KC_LOGIN: 'invalid' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /run: deploy\/install\.sh --create-user/);
    assert.ok(h.env().includes('MAGNET_DOMAIN='), 'the install itself was written');
  });

  test('without --create-user the next-steps text still offers the tunnel and the new command', () => {
    const h = makeHarness(tmpDirs);
    const r = h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ssh -L 8080:127\.0\.0\.1:8080/);
    assert.match(r.stdout, /deploy\/install\.sh --create-user you@example\.com/);
    // The printed backup route is one backup.sh accepts: a post-quantum key made with age 1.3.0 or newer (#1020, wording finding 3).
    assert.match(r.stdout, /age 1\.3\.0 or newer/);
    assert.match(r.stdout, /age-keygen -pq -o magnet-backup-key\.txt/);
    assert.match(r.stdout, /backup\.sh --recipient-file public-key\.txt --out DIR/);
    assert.doesNotMatch(r.stdout, /--recipient age1\.\.\./);
    // The easy route comes first, and the console route names its one-time prerequisite (#1020, wording finding 1).
    assert.ok(r.stdout.indexOf('--create-user you@example.com') < r.stdout.indexOf('ssh -L'));
    assert.match(r.stdout, /one-time step in deploy\/proxy\/README\.md/);
    assert.match(r.stdout, /do not print the whole file/);
    assert.equal(h.dockerCalls().filter((c) => /\[exec\]/.test(c)).length, 0);
  });
});

describe('install.sh --pull together with --create-user', () => {
  test('pulls, builds web-app, starts, then creates the user', () => {
    const h = makeHarness(tmpDirs);
    const tag = 'v1.2.3';
    const r = h.run([
      ...['--domain', DOMAIN, '--no-kvm', '--skip-dns-check', '--pull', '--image-tag', tag],
      ...['--create-user', EMAIL],
    ]);
    assert.equal(r.status, 0, r.stderr);
    const calls = h.dockerCalls().map((c) => c.trim());
    const idx = (re) => calls.findIndex((c) => re.test(c));
    assert.ok(idx(/\[pull\]/) < idx(/\[build\]/));
    assert.ok(idx(/\[build\]/) < idx(/\[up\]/));
    assert.ok(idx(/\[up\]/) < idx(/\[exec\]/));
    assert.match(r.stdout, TEMP_PW);
  });

  test('--create-user alone refuses --pull, which would be silently ignored', () => {
    const r = installed().run(['--create-user', EMAIL, '--pull', '--image-tag', 'v1']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /only adds a user/);
  });
});

describe('install.sh --help', () => {
  test('lists --create-user and --name', () => {
    const r = installed().run(['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /--create-user you@example\.com \[--name "Your Name"\]/);
  });
});

describe('install.sh refuses a second run, and says how to finish or start over (#1020, wording finding 2)', () => {
  test('an existing .env: names both routes and that nothing was changed', () => {
    const h = installed();
    const before = h.env();
    const r = h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /never overwrites secrets/);
    assert.match(r.stderr, /deploy\/status\.sh --wait 300/);
    assert.match(r.stderr, /deploy\/uninstall\.sh --purge --no-backup/);
    assert.match(r.stderr, /Nothing was changed\./);
    assert.equal(h.env(), before);
  });

  test('existing Magnet volumes, no .env: the message names the exact volumes; running its docker command clears them and the installer goes on', () => {
    const h = makeHarness(tmpDirs);
    const mine = [
      'magnet_postgres18-data',
      'magnet_vault-init-data',
      'magnet_minio-data',
      'magnet_proxy-data',
    ];
    const other = ['magnet_unrelated-data', 'magnet_postgres18-data-old', 'someone_elses_db'];
    h.setVolumes([...mine, ...other]);
    const r = h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /already has Magnet data in Docker volumes:/);
    assert.match(r.stderr, /Nothing was written\./);
    assert.throws(() => h.env());
    // There is no .env, so the two scripts the old message named cannot work; it must not send the operator there.
    assert.doesNotMatch(r.stderr, /deploy\/uninstall\.sh --purge/);
    assert.match(r.stderr, /vault-init-data holds the Vault unseal key/);
    assert.match(r.stderr, /cannot work on them/);
    // The command is in the message: run exactly that text.
    const cmd = r.stderr.match(/: (docker volume rm [^(\n]+?) \(Docker refuses/)?.[1];
    assert.ok(cmd, r.stderr);
    assert.deepEqual(
      cmd.split(' ').slice(3).sort(),
      [...mine].sort(),
      "exactly this install's volumes, no prune, no pattern",
    );
    const rm = h.shell(cmd);
    assert.equal(rm.status, 0, rm.stderr);
    assert.deepEqual(h.volumes().sort(), [...other].sort());
    // The retry is not stopped by the volumes any more.
    const again = h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check']);
    assert.doesNotMatch(again.stderr, /already has Magnet data/);
  });

  test('existing volumes of two projects: both are named, each with its own prefix', () => {
    const h = makeHarness(tmpDirs);
    h.setVolumes(['postgres18-data', 'vault-init-data', 'two_postgres18-data', 'two_vault-data']);
    const r = h.run(['--domain', DOMAIN, '--no-kvm', '--skip-dns-check']);
    assert.notEqual(r.status, 0);
    const cmd = r.stderr.match(/: (docker volume rm [^(\n]+?) \(Docker refuses/)?.[1];
    assert.ok(cmd, r.stderr);
    assert.deepEqual(cmd.split(' ').slice(3).sort(), [
      'postgres18-data',
      'two_postgres18-data',
      'two_vault-data',
      'vault-init-data',
    ]);
  });
});
