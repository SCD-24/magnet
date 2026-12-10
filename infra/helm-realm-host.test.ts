import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

/**
 * Kubernetes install: the `magnet-keycloak-realm` ConfigMap carries the realm import with the dev origin
 * http://localhost:5173 replaced by the ingress origin, so a first install needs no admin-console step. Reads
 * `helm template` output only; no Keycloak imports anything here.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const DEV_ORIGIN = 'http://localhost:5173';

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';
const itHelm = helmAvailable || helmRequired ? it : it.skip;

const BASE = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
  // Production services need an https issuer when the ingress is off or has no TLS.
  '--set',
  'keycloak.externalUrl=https://sso.example.com/auth',
];

/** The realm JSON the ConfigMap would hand to Keycloak. */
function realm(...args: string[]): string {
  const res = spawnSync(
    'helm',
    [
      'template',
      'magnet',
      chart,
      '--namespace',
      'magnet',
      '--show-only',
      'templates/keycloak-realm-configmap.yaml',
      ...BASE,
      ...args,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  const doc = parseAllDocuments(res.stdout)[0]?.toJS() as { data: Record<string, string> };
  return doc.data['magnet-realm.json'] ?? '';
}

type Realm = { clients: { clientId: string; redirectUris?: string[]; webOrigins?: string[] }[] };
const webClient = (text: string): Realm['clients'][number] => {
  const client = (JSON.parse(text) as Realm).clients.find((c) => c.clientId === 'magnet-web');
  if (!client) throw new Error('no magnet-web client in the realm');
  return client;
};

describe('Keycloak realm import follows ingress.host', () => {
  it('has the dev origin in the realm file (the replacement has something to replace)', () => {
    const file = readFileSync(join(chart, 'files/keycloak/magnet-realm.json'), 'utf8');
    expect(file).toContain(DEV_ORIGIN);
  });

  itHelm('uses the https ingress origin for the magnet-web client', () => {
    const text = realm('--set', 'ingress.host=chat.example.com');
    expect(text).not.toContain(DEV_ORIGIN);
    const client = webClient(text);
    expect(client.redirectUris).toEqual(['https://chat.example.com/*']);
    expect(client.webOrigins).toEqual(['https://chat.example.com']);
  });

  itHelm('uses http when the ingress has no TLS', () => {
    const client = webClient(
      realm('--set', 'ingress.host=h.test', '--set', 'ingress.tls.enabled=false'),
    );
    expect(client.redirectUris).toEqual(['http://h.test/*']);
    expect(client.webOrigins).toEqual(['http://h.test']);
  });

  itHelm('keeps the dev origin, and the rest of the file, when the ingress is off', () => {
    const text = realm('--set', 'ingress.enabled=false');
    const file = readFileSync(join(chart, 'files/keycloak/magnet-realm.json'), 'utf8');
    expect(JSON.parse(text)).toEqual(JSON.parse(file));
    expect(webClient(text).webOrigins).toContain(DEV_ORIGIN);
  });

  itHelm('changes nothing but the two origins', () => {
    const file = readFileSync(join(chart, 'files/keycloak/magnet-realm.json'), 'utf8');
    const text = realm('--set', 'ingress.host=chat.example.com');
    expect(text).toBe(file.trimEnd().replaceAll(DEV_ORIGIN, 'https://chat.example.com'));
  });
});

describe('ingress host values are host names', () => {
  const BAD = [
    'a"b.example.com',
    'a.example.com","https://evil.test/*',
    'a.example.com,b.example.com',
    '*.example.com',
    'example.com/evil',
    'example.com\nx.test',
    'EXAMPLE.com',
    '-a.example.com',
    'localhost',
  ];

  // A values file, not --set: helm's --set splits a value at its commas.
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'helm-host-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const withValue = (key: string, value: string): string[] => {
    const file = join(dir, 'values.json');
    writeFileSync(file, JSON.stringify({ ingress: { [key]: value } }));
    return ['-f', file];
  };

  for (const key of ['host', 'apiHost', 'eventsHost']) {
    itHelm(`rejects a malformed ingress.${key}`, () => {
      for (const value of BAD) {
        expect(() => realm(...withValue(key, value)), `${key}=${value}`).toThrow(/ingress/);
      }
    });
  }

  itHelm('accepts ordinary host names, also on apiHost and eventsHost', () => {
    const client = webClient(
      realm(
        '--set-string',
        'ingress.host=chat.example.com',
        '--set-string',
        'ingress.apiHost=api-1.chat.example.com',
        '--set-string',
        'ingress.eventsHost=events.chat.example.com',
      ),
    );
    expect(client.redirectUris).toEqual(['https://chat.example.com/*']);
  });
});
