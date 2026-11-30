import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// #823 item A: the realm security script runs by itself in the Compose and Helm bring-up.
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');
const abs = (rel: string): string => fileURLToPath(new URL(`../${rel}`, import.meta.url));

const WRAPPER = 'infra/keycloak-upgrade/apply-realm-security-retry.sh';
const SCRIPT = 'infra/keycloak-upgrade/apply-realm-security.sh';
const scratch = mkdtempSync(join(tmpdir(), 'kc-wiring-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The wrapper next to a fake apply script that logs each call and exits with the next code of $CODES.
const fakeDir = join(scratch, 'fake');
const counter = join(scratch, 'count');
function setupFake(): void {
  rmSync(fakeDir, { recursive: true, force: true });
  spawnSync('mkdir', ['-p', fakeDir]);
  copyFileSync(abs(WRAPPER), join(fakeDir, 'apply-realm-security-retry.sh'));
  writeFileSync(
    join(fakeDir, 'apply-realm-security.sh'),
    [
      '#!/bin/sh',
      'n=$(cat "$COUNTER" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$COUNTER"',
      'echo "args=$*" >> "$COUNTER.log"',
      'set -- $CODES',
      'eval "code=\\${$n:-\\${$#}}"',
      'exit "$code"',
      '',
    ].join('\n'),
  );
}

function runWrapper(
  codes: string,
  env: Record<string, string> = {},
  args: string[] = [],
): { status: number | null; calls: number; stderr: string; argv: string[] } {
  setupFake();
  rmSync(counter, { force: true });
  rmSync(`${counter}.log`, { force: true });
  const r = spawnSync('sh', [join(fakeDir, 'apply-realm-security-retry.sh'), ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      COUNTER: counter,
      CODES: codes,
      KC_WAIT_INTERVAL: '0',
      ...env,
    },
  });
  let calls = 0;
  let argv: string[] = [];
  try {
    calls = Number(readFileSync(counter, 'utf8').trim());
    argv = readFileSync(`${counter}.log`, 'utf8').trim().split('\n');
  } catch {
    // never reached the script
  }
  return { status: r.status, calls, stderr: r.stderr, argv };
}

describe('apply-realm-security-retry.sh keeps the script fail-closed', () => {
  it('exits 0 only when the script exits 0, on the first try', () => {
    const r = runWrapper('0');
    expect(r.status).toBe(0);
    expect(r.calls).toBe(1);
  });

  it.each([2, 3, 4])('passes exit %i through at once, without retrying', (code) => {
    const r = runWrapper(String(code), { KC_WAIT_ATTEMPTS: '5' });
    expect(r.status).toBe(code);
    expect(r.calls).toBe(1);
  });

  it('retries exit 1 (Keycloak not ready) and succeeds when it comes up', () => {
    const r = runWrapper('1 1 0', { KC_WAIT_ATTEMPTS: '5' });
    expect(r.status).toBe(0);
    expect(r.calls).toBe(3);
  });

  it('does not retry a 3 or 4 that follows a 1, and never turns it into 0', () => {
    for (const code of [3, 4]) {
      const r = runWrapper(`1 ${code}`, { KC_WAIT_ATTEMPTS: '5' });
      expect(r.status).toBe(code);
      expect(r.calls).toBe(2);
    }
  });

  it('gives up with exit 1 after KC_WAIT_ATTEMPTS tries', () => {
    const r = runWrapper('1', { KC_WAIT_ATTEMPTS: '3' });
    expect(r.status).toBe(1);
    expect(r.calls).toBe(3);
    expect(r.stderr).toContain('giving up');
  });

  it('passes its arguments (--force) to the script', () => {
    const r = runWrapper('0', {}, ['--force']);
    expect(r.argv).toEqual(['args=--force']);
  });

  it.each([
    ['KC_WAIT_ATTEMPTS', '0'],
    ['KC_WAIT_ATTEMPTS', 'x'],
    ['KC_WAIT_INTERVAL', '-1'],
    ['KC_WAIT_ATTEMPTS', '99999'],
    ['KC_WAIT_ATTEMPTS', '123456'],
    ['KC_WAIT_ATTEMPTS', '99999999999999999999'],
    ['KC_WAIT_ATTEMPTS', '00'],
    ['KC_WAIT_INTERVAL', '123456'],
    ['KC_WAIT_INTERVAL', '99999999999999999999'],
    ['KC_WAIT_INTERVAL', '99999'],
  ])('rejects %s=%s with exit 2 before running the script', (name, value) => {
    const r = runWrapper('0', { [name]: value });
    expect(r.status).toBe(2);
    expect(r.calls).toBe(0);
  });

  it('with the real script and an unreadable realm: exit 4, one kcadm update never made', () => {
    // fake kcadm: login works, `get` prints an error text (not the pretty JSON), so the script exits 4.
    const kcadm = join(scratch, 'kcadm.sh');
    const log = join(scratch, 'kcadm.log');
    writeFileSync(
      kcadm,
      [
        '#!/bin/sh',
        'echo "$1 pw=${KC_CLI_PASSWORD:-}" >> "$KCADM_LOG"',
        'if [ "$1" = get ]; then echo "HTTP 403 Forbidden"; fi',
        '',
      ].join('\n'),
    );
    chmodSync(kcadm, 0o755);
    rmSync(log, { force: true });
    const r = spawnSync('sh', [abs(WRAPPER)], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        KCADM: kcadm,
        KCADM_LOG: log,
        KC_ADMIN_USER: 'admin',
        KC_ADMIN_PASSWORD: 'pw-from-env',
        KC_WAIT_ATTEMPTS: '5',
        KC_WAIT_INTERVAL: '0',
      },
    });
    expect(r.status).toBe(4);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toEqual(['config pw=pw-from-env', 'get pw=']);
    expect(r.stdout + r.stderr).not.toContain('pw-from-env');
  });

  it('never takes the password as an argument or prints it', () => {
    // Comments may name the variables; the code must not touch them.
    const text = read(WRAPPER).replace(/^\s*#.*$/gm, '');
    expect(text).not.toMatch(/--password|--secret|KC_ADMIN_PASSWORD|_PASSWORD/);
  });
});

describe('Compose one-shot keycloak-realm-security', () => {
  const compose = parse(read('docker-compose.yml')) as {
    services: Record<
      string,
      {
        image?: string;
        entrypoint?: string[];
        command?: unknown;
        volumes?: string[];
        restart?: string;
        environment?: Record<string, string>;
        depends_on?: Record<string, { condition: string }>;
      }
    >;
  };
  const svc = compose.services['keycloak-realm-security'];

  it('runs the wrapper in the Keycloak image after keycloak started, as a one-shot', () => {
    expect(svc?.image).toBe(compose.services.keycloak?.image);
    expect(svc?.entrypoint).toEqual(['/bin/sh', '/upgrade/apply-realm-security-retry.sh']);
    expect(svc?.volumes).toEqual([
      './infra/keycloak-upgrade:/upgrade:ro',
      '${MAGNET_TLS_DIR:-./infra/tls/dev}/keycloak/ca.crt:/keycloak-ca/ca.crt:ro',
    ]);
    expect(svc?.restart).toBe('no');
    expect(svc?.depends_on?.keycloak).toEqual({ condition: 'service_started' });
    expect(svc?.depends_on?.['tls-init']).toEqual({ condition: 'service_completed_successfully' });
  });

  it('takes the admin credentials from .env through environment variables, not arguments', () => {
    expect(svc?.command).toBeUndefined();
    expect(svc?.entrypoint?.join(' ')).not.toMatch(/pass/i);
    expect(svc?.environment?.KC_BOOTSTRAP_ADMIN_USERNAME).toBe(
      '${KEYCLOAK_ADMIN_USER:?set in .env}',
    );
    expect(svc?.environment?.KC_BOOTSTRAP_ADMIN_PASSWORD).toBe(
      '${KEYCLOAK_ADMIN_PASSWORD:?set in .env}',
    );
    // https over the Compose network, trusting only the dev CA from tls-init (#919, #933).
    expect(svc?.environment?.KC_URL).toBe('https://keycloak:8443');
    expect(svc?.environment?.KC_CA_FILE).toBe('/keycloak-ca/ca.crt');
  });

  it('does not set KC_ALLOW_WEAKER to a forcing value by default', () => {
    expect(svc?.environment?.KC_ALLOW_WEAKER).toBe('${KC_ALLOW_WEAKER:-}');
  });

  it('is not a dependency of any service (a refused realm must not take the stack down)', () => {
    for (const [name, other] of Object.entries(compose.services)) {
      expect(Object.keys(other.depends_on ?? {}), name).not.toContain('keycloak-realm-security');
    }
  });
});

describe('Helm post-install/post-upgrade hook keycloak-realm-security', () => {
  const job = read('deploy/helm/magnet/templates/hooks/keycloak-realm-security-job.yaml');

  it('ships byte-identical copies of both scripts', () => {
    for (const name of ['apply-realm-security.sh', 'apply-realm-security-retry.sh']) {
      expect(read(`deploy/helm/magnet/files/keycloak/${name}`), name).toBe(
        read(`infra/keycloak-upgrade/${name}`),
      );
    }
    expect(read(SCRIPT)).toContain('exit 3');
    expect(read(SCRIPT)).toContain('exit 4');
  });

  it('is a post-install,post-upgrade hook that is kept when it fails', () => {
    expect(job).toContain('"events" "post-install,post-upgrade"');
    expect(job).toContain('"policy" "before-hook-creation,hook-succeeded"');
    expect(job).toContain('backoffLimit: 0');
    expect(job).toContain('and .Values.keycloak.enabled .Values.realmSecurity.enabled');
  });

  it('reads the admin credentials from the magnet-keycloak-admin Secret into env, never args', () => {
    for (const key of ['KEYCLOAK_ADMIN', 'KEYCLOAK_ADMIN_PASSWORD']) {
      expect(job).toMatch(
        new RegExp(
          `name: ${key}\\n\\s+valueFrom:\\n\\s+secretKeyRef:\\n\\s+name: magnet-keycloak-admin\\n\\s+key: ${key}\\n`,
        ),
      );
    }
    expect(job).not.toMatch(/^\s*args:/m);
    expect(job).not.toMatch(/--password|--secret|--force/);
    expect(job).toContain('command: ["/bin/sh", "/scripts/apply-realm-security-retry.sh"]');
    expect(job).not.toMatch(/kind:\s*Secret\s*$/m);
  });

  it('runs hardened: non-root, read-only root fs, no service account token', () => {
    expect(job).toContain('runAsNonRoot: true');
    expect(job).toContain('automountServiceAccountToken: false');
    expect(job).toContain('magnet.containerSecurityContext');
  });

  it('defaults to the Keycloak version the chart runs, pinned by digest', () => {
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      realmSecurity: {
        enabled: boolean;
        image: { repository: string; tag: string; digest: string };
      };
      keycloak: { image: { tag: string } };
    };
    expect(values.realmSecurity.enabled).toBe(true);
    expect(values.realmSecurity.image.repository).toBe('quay.io/keycloak/keycloak');
    expect(values.realmSecurity.image.tag).toBe(values.keycloak.image.tag);
    expect(values.realmSecurity.image.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(read('docker-compose.yml')).toContain(`keycloak:${values.keycloak.image.tag}`);
  });

  // #933: the admin lockout the script sets lasts up to maxFailureWaitSeconds. Anyone who can reach
  // the master login can trigger it, so a retry window that is not longer fails the install.
  describe('retry window against the admin lockout (#933)', () => {
    const lockout = Number(/-s maxFailureWaitSeconds=(\d+)/.exec(read(SCRIPT))?.[1]);
    const wrapperDefault = (rel: string): { attempts: number; interval: number } => {
      const src = read(rel);
      return {
        attempts: Number(/ATTEMPTS="\$\{KC_WAIT_ATTEMPTS:-(\d+)\}"/.exec(src)?.[1]),
        interval: Number(/INTERVAL="\$\{KC_WAIT_INTERVAL:-(\d+)\}"/.exec(src)?.[1]),
      };
    };

    it('reads the lockout from the script', () => {
      expect(lockout).toBeGreaterThan(0);
    });

    it.each([WRAPPER, 'deploy/helm/magnet/files/keycloak/apply-realm-security-retry.sh'])(
      'the default window of %s is longer than the lockout',
      (rel) => {
        const { attempts, interval } = wrapperDefault(rel);
        expect(attempts * interval).toBeGreaterThan(lockout);
      },
    );

    it('the Helm hook sets attempts that outlast the lockout, and its deadline outlasts the retries', () => {
      const job = read('deploy/helm/magnet/templates/hooks/keycloak-realm-security-job.yaml');
      const attempts = Number(/name: KC_WAIT_ATTEMPTS\s+value: "(\d+)"/.exec(job)?.[1]);
      const { interval } = wrapperDefault(WRAPPER);
      expect(attempts * interval).toBeGreaterThan(lockout);
      // The Job dies at the deadline, whatever the wrapper still has left to retry.
      for (const rel of ['deploy/helm/magnet/values.yaml', 'deploy/helm/values.base.yaml']) {
        const values = parse(read(rel)) as { realmSecurity: { activeDeadlineSeconds: number } };
        expect(values.realmSecurity.activeDeadlineSeconds).toBeGreaterThan(attempts * interval);
      }
    });

    it('the Compose services that run the wrapper do not shorten the window', () => {
      for (const rel of ['docker-compose.yml', 'deploy/compose/proxy.yml']) {
        const compose = read(rel);
        const set = [...compose.matchAll(/KC_WAIT_(ATTEMPTS|INTERVAL):\s*['"]?(\d+)/g)];
        const { attempts, interval } = wrapperDefault(WRAPPER);
        const a = Number(set.find((m) => m[1] === 'ATTEMPTS')?.[2] ?? attempts);
        const i = Number(set.find((m) => m[1] === 'INTERVAL')?.[2] ?? interval);
        expect(a * i).toBeGreaterThan(lockout);
      }
    });
  });
});
