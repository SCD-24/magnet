import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
