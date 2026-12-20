import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';

export const upgradeScript = fileURLToPath(
  new URL('./keycloak-upgrade/apply-realm-security.sh', import.meta.url),
);
export const scratch = mkdtempSync(join(tmpdir(), 'kc-upgrade-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

export const fakeKcadm = join(scratch, 'kcadm.sh');
writeFileSync(
  fakeKcadm,
  [
    '#!/bin/sh',
    'echo "$* [pw=${KC_CLI_PASSWORD:-}]" >> "$FAKE_LOG"',
    'if [ "$1" = update ] && [ "$2" = "${FAKE_FAIL_UPDATE:-}" ]; then exit 1; fi',
    'if [ "$1" = get ] && [ "$2" = clients ] && [ -n "${FAKE_CLIENTS_FAIL+x}" ]; then exit 1; fi',
    'if [ "$1" = get ] && [ "$2" = clients ]; then case "$*" in *"--fields clientId"*) printf "%s\\n" "$FAKE_CLIENT_IDS"; exit 0;; esac; fi',
    'if [ "$1" = get ] && [ "$2" = identity-provider/instances ]; then printf "%s\\n" "${FAKE_IDPS-[ ]}"; exit 0; fi',
    'if [ "$1" = get ] && [ "$2" = clients ] && [ -n "${FAKE_CLIENTS+x}" ]; then printf "%s\\n" "$FAKE_CLIENTS"; exit 0; fi',
    'if [ "$1" = get ]; then',
    '  if [ "$2" = realms/master ] && [ -n "${FAKE_REALM_MASTER+x}" ]; then printf "%s\\n" "$FAKE_REALM_MASTER"; else printf "%s\\n" "$FAKE_REALM"; fi',
    'fi',
    '',
  ].join('\n'),
);
chmodSync(fakeKcadm, 0o755);

export function realmJson(values: Record<string, string | number | boolean>): string {
  const lines = Object.entries(values).map(
    ([k, v]) => `  "${k}" : ${typeof v === 'string' ? `"${v}"` : String(v)}`,
  );
  return `{\n${lines.join(',\n')}\n}`;
}

export function clientIdsJson(extra: string[] = []): string {
  const ids = [
    'account',
    'account-console',
    'admin-cli',
    'broker',
    'magnet-web',
    'realm-management',
    'security-admin-console',
    ...extra,
  ];
  return `[ ${ids.map((id) => `{\n  "clientId" : "${id}"\n}`).join(', ')} ]`;
}

export const OURS = {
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

export function runUpgrade(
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
      FAKE_CLIENT_IDS: clientIdsJson(),
      ...opts.env,
    },
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { ...res, calls, updated: calls.some((c) => c.startsWith('update ')) };
}
