import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

describe('helm chart realm and SPIRE config', () => {
  it('ships a byte-identical copy of the Keycloak realm', () => {
    expect(read('deploy/helm/magnet/files/keycloak/magnet-realm.json')).toBe(
      read('infra/keycloak/magnet-realm.json'),
    );
  });

  it('uses the SPIRE trust domain from infra/spire/server.conf', () => {
    const conf = /trust_domain\s*=\s*"([^"]+)"/.exec(read('infra/spire/server.conf'));
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      spire: { global: { spire: { trustDomain: string } } };
    };
    expect(conf?.[1]).toBe('magnet.local');
    expect(values.spire.global.spire.trustDomain).toBe(conf?.[1]);
  });
});
