import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The step-up freshness limit (#948). The Policy Guard (Rust) and the Platform API (TypeScript)
 * cannot share one constant, so this test is the single check that keeps every copy equal:
 *
 * - policy-guard `DEFAULT_STEP_UP_MAX_AGE_SECS` (judges approvals and gate-switch changes),
 * - platform-api `STEP_UP_MAX_AGE_SECS` (`hasFreshStepUp`, the computer root switch),
 * - the Keycloak `loa2-condition` `loa-max-age` (how long the realm treats WebAuthn as fresh),
 *   in the Compose copy and the Helm copy of the realm.
 *
 * No deployment sets `STEP_UP_MAX_AGE_SECS` for the Guard: the Platform API has no such knob, so an
 * override on one side only would let them drift.
 */
const LIMIT_SECS = 300;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

function numberAfter(source: string, pattern: RegExp, what: string): number {
  const m = pattern.exec(source);
  if (!m?.[1]) throw new Error(`${what}: not found`);
  return Number(m[1].replaceAll('_', ''));
}

function realmLoaMaxAge(rel: string): number {
  const realm = JSON.parse(read(rel)) as {
    authenticatorConfig: { alias: string; config: Record<string, string> }[];
  };
  const cfg = realm.authenticatorConfig.find((c) => c.alias === 'loa2-condition');
  return Number(cfg?.config['loa-max-age']);
}

function filesUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) filesUnder(rel, out);
    else out.push(rel);
  }
  return out;
}

describe('the step-up freshness limit has one value everywhere (#948)', () => {
  it('policy-guard defaults to it', () => {
    const src = read('services/policy-guard/src/config.rs');
    const v = numberAfter(
      src,
      /pub const DEFAULT_STEP_UP_MAX_AGE_SECS: i64 = ([0-9_]+);/,
      'DEFAULT_STEP_UP_MAX_AGE_SECS',
    );
    expect(v).toBe(LIMIT_SECS);
  });

  it('platform-api uses it', () => {
    const src = read('services/platform-api/src/channels.ts');
    const v = numberAfter(
      src,
      /export const STEP_UP_MAX_AGE_SECS = ([0-9_]+);/,
      'STEP_UP_MAX_AGE_SECS',
    );
    expect(v).toBe(LIMIT_SECS);
  });

  it('both Keycloak realm copies keep a WebAuthn login fresh for it', () => {
    expect(realmLoaMaxAge('infra/keycloak/magnet-realm.json')).toBe(LIMIT_SECS);
    expect(realmLoaMaxAge('deploy/helm/magnet/files/keycloak/magnet-realm.json')).toBe(LIMIT_SECS);
  });

  it('no deployment file overrides it for the Guard alone', () => {
    const files = [
      'docker-compose.yml',
      '.env.example',
      ...filesUnder('deploy').filter((f) => !f.endsWith('.json')),
    ];
    const offenders = files.filter((f) => {
      try {
        return read(f).includes('STEP_UP_MAX_AGE_SECS');
      } catch {
        return false;
      }
    });
    expect(offenders).toEqual([]);
  });
});
