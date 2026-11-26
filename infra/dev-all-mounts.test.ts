import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildServiceList } from '../scripts/dev-all-services.mjs';

interface Service {
  name: string;
  language?: string;
  package?: string;
  compose?: { env?: Record<string, string>; volumes?: string[] };
  [key: string]: unknown;
}

const manifest = parse(
  readFileSync(fileURLToPath(new URL('../deploy/services.yaml', import.meta.url)), 'utf8'),
) as { services: Service[] };
const composeDir = '/repo/deploy/compose';

describe('dev:all bind-mounted folders for host processes', () => {
  it('maps oauth-broker OAUTH_CONNECTORS_DIR to the host connectors folder from the bind mount', () => {
    const broker = manifest.services.find((svc) => svc.name === 'oauth-broker');
    const [source, mountPath] = (broker?.compose?.volumes ?? [])[0]?.split(':') ?? [];
    expect(mountPath).toBe(broker?.compose?.env?.OAUTH_CONNECTORS_DIR);
    const [spec] = buildServiceList(
      { services: [broker] },
      { VAULT_OAUTH_BROKER_TOKEN: 'vault-token' },
      { composeDir },
    );
    expect(spec?.env.OAUTH_CONNECTORS_DIR).toBe(resolve(composeDir, source ?? ''));
    expect(spec?.env.OAUTH_CONNECTORS_DIR).toBe('/repo/services/tool-mcp-registry/connectors');
  });

  it('leaves a value inside a named volume unchanged, and maps bind sources with ${VAR} defaults', () => {
    const fixture: Service = {
      name: 'fixture',
      language: 'node',
      package: '@x/fixture',
      compose: {
        env: {
          STATE_DIR: '/var/lib/x/sub',
          CFG_FILE: '/srv/cfg/file.json',
          SECRET_FILE: '/srv/secret/key',
        },
        volumes: ['state-vol:/var/lib/x', '${CFG_DIR:-./cfg}:/srv/cfg:ro', './secret:/srv/secret'],
      },
    };
    const run = (dotenv: Record<string, string>) =>
      buildServiceList({ services: [fixture] }, dotenv, { composeDir })[0]?.env;
    expect(run({})).toEqual({
      STATE_DIR: '/var/lib/x/sub',
      CFG_FILE: '/repo/deploy/compose/cfg/file.json',
      SECRET_FILE: '/repo/deploy/compose/secret/key',
    });
    expect(run({ CFG_DIR: '/opt/cfg' }).CFG_FILE).toBe('/opt/cfg/file.json');
  });
});
