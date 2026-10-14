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
) as { realm: string; registrationAllowed: boolean; clients: Client[] };

describe('magnet realm import', () => {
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
