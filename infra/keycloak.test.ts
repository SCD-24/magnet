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
