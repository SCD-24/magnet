import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

interface Client {
  clientId: string;
  publicClient: boolean;
  standardFlowEnabled: boolean;
  implicitFlowEnabled: boolean;
  attributes: Record<string, string>;
  protocolMappers: { protocolMapper: string; config: Record<string, string> }[];
}
const realm = JSON.parse(
  readFileSync(fileURLToPath(new URL('./keycloak/magnet-realm.json', import.meta.url)), 'utf8'),
) as {
  realm: string;
  registrationAllowed: boolean;
  bruteForceProtected?: boolean;
  permanentLockout?: boolean;
  failureFactor?: number;
  maxFailureWaitSeconds?: number;
  passwordPolicy?: string;
  browserFlow: string;
  attributes: Record<string, string>;
  authenticationFlows: { alias: string }[];
  requiredActions: { alias: string; enabled: boolean }[];
  clients: Client[];
};

const upgradeScript = fileURLToPath(
  new URL('./keycloak-upgrade/apply-realm-security.sh', import.meta.url),
);
const scratch = mkdtempSync(join(tmpdir(), 'kc-upgrade-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// A fake kcadm: logs every call (argv, and whether KC_CLI_PASSWORD was set) and prints $FAKE_REALM for `get`.
const fakeKcadm = join(scratch, 'kcadm.sh');
writeFileSync(
  fakeKcadm,
  [
    '#!/bin/sh',
    'echo "$* [pw=${KC_CLI_PASSWORD:-}]" >> "$FAKE_LOG"',
    'if [ "$1" = get ]; then printf "%s\\n" "$FAKE_REALM"; fi',
    '',
  ].join('\n'),
);
chmodSync(fakeKcadm, 0o755);

// Same shape as `kcadm get realms/magnet --fields ...`: pretty JSON, `"key" : value`.
function realmJson(values: Record<string, string | number | boolean>): string {
  const lines = Object.entries(values).map(
    ([k, v]) => `  "${k}" : ${typeof v === 'string' ? `"${v}"` : String(v)}`,
  );
  return `{\n${lines.join(',\n')}\n}`;
}

const OURS = {
  bruteForceProtected: true,
  permanentLockout: false,
  failureFactor: 5,
  waitIncrementSeconds: 60,
  quickLoginCheckMilliSeconds: 1000,
  minimumQuickLoginWaitSeconds: 60,
  maxFailureWaitSeconds: 900,
  maxDeltaTimeSeconds: 43200,
  passwordPolicy: 'length(12) and notUsername and notEmail',
};

function runUpgrade(
  name: string,
  current: Record<string, string | number | boolean>,
  opts: { args?: string[]; env?: Record<string, string> } = {},
) {
  const log = join(scratch, `${name}.log`);
  writeFileSync(log, '');
  const res = spawnSync('sh', [upgradeScript, ...(opts.args ?? [])], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      KCADM: fakeKcadm,
      KC_ADMIN_USER: 'admin',
      KC_ADMIN_PASSWORD: 's3cret',
      FAKE_LOG: log,
      FAKE_REALM: realmJson(current),
      ...opts.env,
    },
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { ...res, calls, updated: calls.some((c) => c.startsWith('update ')) };
}

describe('apply-realm-security.sh keeps a stricter realm (#823)', () => {
  it('applies the values to a realm with the Keycloak defaults (lockout off, no policy)', () => {
    const r = runUpgrade('defaults', { bruteForceProtected: false, permanentLockout: false });
    expect(r.status).toBe(0);
    expect(r.updated).toBe(true);
    // The password reaches kcadm through the environment only, never argv.
    expect(r.calls.filter((c) => c.includes('s3cret') && !c.endsWith('[pw=s3cret]'))).toEqual([]);
    expect(r.calls.filter((c) => c.includes('[pw=s3cret]')).length).toBe(1);
    expect(r.calls.find((c) => c.startsWith('get '))).toContain('--fields');
  });

  it('reads the realm before it writes', () => {
    const r = runUpgrade('order', OURS);
    const verbs = r.calls.map((c) => c.split(' ')[0]);
    expect(verbs.indexOf('get')).toBeGreaterThan(-1);
    expect(verbs.indexOf('get')).toBeLessThan(verbs.indexOf('update'));
  });

  it('applies when the realm already has exactly the script values', () => {
    const r = runUpgrade('equal', OURS);
    expect(r.status).toBe(0);
    expect(r.updated).toBe(true);
  });

  it('applies when the realm is weaker than the script', () => {
    const r = runUpgrade('weaker-realm', {
      ...OURS,
      failureFactor: 10,
      maxFailureWaitSeconds: 300,
      passwordPolicy: 'length(8)',
    });
    expect(r.status).toBe(0);
    expect(r.updated).toBe(true);
  });

  it('refuses when the realm is stricter in several values at once', () => {
    const r = runUpgrade('stricter-ok', {
      ...OURS,
      failureFactor: 3,
      maxFailureWaitSeconds: 1800,
      passwordPolicy: 'length(14) and notUsername and notEmail and digits(1)',
    });
    // Stricter lockout and a longer, richer policy: must be kept, not applied over.
    expect(r.stderr).toMatch(/failureFactor[\s\S]*maxFailureWaitSeconds[\s\S]*passwordPolicy/);
    expect(r.status).toBe(3);
    expect(r.updated).toBe(false);
  });

  it.each([
    ['longer minimum length', { passwordPolicy: 'length(14) and notUsername and notEmail' }],
    ['extra rule', { passwordPolicy: 'length(12) and notUsername and notEmail and digits(1)' }],
    ['fewer failures allowed', { failureFactor: 3 }],
    ['longer maximum wait', { maxFailureWaitSeconds: 1800 }],
    ['longer wait increment', { waitIncrementSeconds: 120 }],
  ])('refuses to lower a stricter realm: %s', (name, strict) => {
    const r = runUpgrade(`refuse-${name.replace(/\W+/g, '-')}`, { ...OURS, ...strict });
    expect(r.status).toBe(3);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('refusing to weaken');
    expect(r.stderr).toContain('--force');
    expect(r.stderr).toContain(Object.keys(strict)[0]);
  });

  it('refuses to turn a permanent lockout or the lockout itself off', () => {
    expect(runUpgrade('perm', { ...OURS, permanentLockout: true }).status).toBe(3);
    // Lockout on in the realm cannot be lowered, but a realm with it off has nothing to keep.
    const off = runUpgrade('off', { bruteForceProtected: false, failureFactor: 1 });
    expect(off.status).toBe(0);
  });

  it('does not treat a missing policy or missing values as stricter', () => {
    const r = runUpgrade('missing', { bruteForceProtected: true });
    expect(r.status).toBe(0);
    expect(r.updated).toBe(true);
  });

  it.each([
    ['--force', { args: ['--force'] }],
    ['KC_ALLOW_WEAKER=1', { env: { KC_ALLOW_WEAKER: '1' } }],
  ])('applies over a stricter realm with %s and says so', (_name, opts) => {
    const r = runUpgrade(
      `force-${_name.replace(/\W+/g, '-')}`,
      { ...OURS, failureFactor: 3 },
      opts,
    );
    expect(r.status).toBe(0);
    expect(r.updated).toBe(true);
    expect(r.stderr).toContain('WARNING: weakening');
  });

  it.each([
    ['empty output', ''],
    ['one-line JSON', '{ "bruteForceProtected" : true, "failureFactor" : 3 }'],
    ['an error text', 'HTTP 403 Forbidden'],
    ['a non-boolean value', '{\n  "bruteForceProtected" : "maybe"\n}'],
  ])('refuses when the current realm cannot be read: %s', (name, raw) => {
    const r = runUpgrade(
      `unreadable-${name.replace(/\W+/g, '-')}`,
      {},
      { env: { FAKE_REALM: raw } },
    );
    expect(r.status).toBe(4);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('cannot read the current values');
  });

  it('does not let --force write over a realm it cannot read', () => {
    // --force overrides a readable, stricter realm only; an unreadable realm is never written blindly.
    const r = runUpgrade('unreadable-force', {}, { args: ['--force'], env: { FAKE_REALM: '' } });
    expect(r.status).toBe(4);
    expect(r.updated).toBe(false);
  });

  it.each(['0', 'false', 'no', ''])(
    'KC_ALLOW_WEAKER=%j does not force over a stricter realm',
    (v) => {
      const r = runUpgrade(
        `allow-${v || 'empty'}`,
        { ...OURS, failureFactor: 3 },
        { env: { KC_ALLOW_WEAKER: v } },
      );
      expect(r.status).toBe(3);
      expect(r.updated).toBe(false);
    },
  );

  it('KC_ALLOW_WEAKER=true forces like 1', () => {
    const r = runUpgrade(
      'allow-true',
      { ...OURS, failureFactor: 3 },
      { env: { KC_ALLOW_WEAKER: 'true' } },
    );
    expect(r.status).toBe(0);
    expect(r.updated).toBe(true);
  });

  it('rejects unknown arguments before touching Keycloak', () => {
    const r = runUpgrade('badarg', OURS, { args: ['--frce'] });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });
});

describe('magnet realm import', () => {
  it('defines the step-up browser flow and acr mapping', () => {
    expect(realm.browserFlow).toBe('browser-stepup');
    expect(realm.authenticationFlows.some((f) => f.alias === 'browser-stepup')).toBe(true);
    expect(JSON.parse(realm.attributes['acr.loa.map'] ?? '{}')).toEqual({ basic: 1, stepup: 2 });
    expect(realm.requiredActions.find((a) => a.alias === 'webauthn-register')?.enabled).toBe(true);
  });

  it('locks out repeated failed logins and enforces a password policy (#787)', () => {
    expect(realm.bruteForceProtected).toBe(true);
    // Temporary lockout only: a permanent one would let anyone lock a known user out for good.
    expect(realm.permanentLockout).toBe(false);
    expect(realm.failureFactor).toBeGreaterThan(0);
    expect(realm.failureFactor).toBeLessThanOrEqual(10);
    expect(realm.maxFailureWaitSeconds).toBeGreaterThan(0);
    expect(realm.passwordPolicy).toBe('length(12) and notUsername and notEmail');
  });

  it('ships an idempotent upgrade script that applies the same values to existing realms (#787)', () => {
    // `--import-realm` skips a realm that already exists, so existing deployments need this step.
    const script = readFileSync(
      fileURLToPath(new URL('./keycloak-upgrade/apply-realm-security.sh', import.meta.url)),
      'utf8',
    );
    const set = Object.fromEntries(
      [...script.matchAll(/-s '?(\w+)=([^'\n\\]+?)'?\s*(?:\\|$)/gm)].map((m) => [m[1], m[2]]),
    );
    const security = [
      'bruteForceProtected',
      'permanentLockout',
      'failureFactor',
      'waitIncrementSeconds',
      'quickLoginCheckMilliSeconds',
      'minimumQuickLoginWaitSeconds',
      'maxFailureWaitSeconds',
      'maxDeltaTimeSeconds',
      'passwordPolicy',
    ] as const;
    const file = realm as unknown as Record<string, unknown>;
    expect(Object.keys(set).sort()).toEqual([...security].sort());
    for (const key of security) expect(set[key]).toBe(String(file[key]));
    expect(script).toContain('update "realms/$REALM"');
    // #823: the admin password must not be a kcadm argument (visible in /proc/<pid>/cmdline and `ps`).
    expect(script).not.toMatch(/--password|--secret/);
    expect(script).toMatch(/^KC_CLI_PASSWORD="\$USER_PASS" "\$KCADM" config credentials /m);
    // dash skips the EXIT trap on a fatal signal, which would leave the 0600 token file behind.
    for (const [sig, code] of [
      ['HUP', 129],
      ['INT', 130],
      ['TERM', 143],
    ] as const) {
      expect(script).toContain(`trap 'exit ${code}' ${sig}`);
    }
  });

  it('declares magnet-web with PKCE S256 and the api audience', () => {
    const client = realm.clients.find((c) => c.clientId === 'magnet-web');
    expect(realm.realm).toBe('magnet');
    expect(realm.registrationAllowed).toBe(true);
    expect(client?.publicClient).toBe(true);
    expect(client?.standardFlowEnabled).toBe(true);
    expect(client?.implicitFlowEnabled).toBe(false);
    expect(client?.attributes['pkce.code.challenge.method']).toBe('S256');
    const mapper = client?.protocolMappers.find((m) => m.protocolMapper === 'oidc-audience-mapper');
    expect(mapper?.config['included.custom.audience']).toBe('magnet-api');
  });
});
