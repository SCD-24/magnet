import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #906 payload codec: agent-runtime, agent-worker, task-scheduler and policy-guard (#946) read TEMPORAL_PAYLOAD_KEY from
 * Vault magnet/temporal/payload-codec, Compose leaves it empty (plaintext), and the kind smoke's
 * Vault seeding writes a value the services accept (not the default hex string).
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');
const CLIENTS = ['agent-runtime', 'agent-worker', 'task-scheduler', 'policy-guard'];
const PATH = 'magnet/temporal/payload-codec';

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';

interface ManifestService {
  name: string;
  secretEnv?: Record<string, { path: string; key: string }>;
  compose?: { env?: Record<string, string> };
}
const manifest = parse(read('deploy/services.yaml')) as { services: ManifestService[] };
const byName = (name: string): ManifestService => {
  const svc = manifest.services.find((s) => s.name === name);
  if (svc === undefined) throw new Error(`no service ${name}`);
  return svc;
};

describe('Temporal payload key wiring (#906)', () => {
  it.each(CLIENTS)(
    '%s reads TEMPORAL_PAYLOAD_KEY from Vault and is plaintext in Compose',
    (name) => {
      expect(byName(name).secretEnv?.['TEMPORAL_PAYLOAD_KEY']).toEqual({ path: PATH, key: 'key' });
      expect(byName(name).compose?.env?.['TEMPORAL_PAYLOAD_KEY']).toBe('${TEMPORAL_PAYLOAD_KEY:-}');
      expect(read('deploy/compose/services.generated.yml')).toContain(
        "TEMPORAL_PAYLOAD_KEY: '${TEMPORAL_PAYLOAD_KEY:-}'",
      );
    },
  );

  it('no other service gets the key', () => {
    const holders = manifest.services
      .filter((s) => s.secretEnv?.['TEMPORAL_PAYLOAD_KEY'] !== undefined)
      .map((s) => s.name)
      .sort();
    expect(holders).toEqual([...CLIENTS].sort());
  });

  it.skipIf(!helmAvailable && !helmRequired)(
    'the chart renders an ExternalSecret entry for the key on each of the four services',
    () => {
      const res = spawnSync(
        'helm',
        [
          'template',
          'magnet',
          chart,
          '--namespace',
          'magnet',
          '-f',
          join(chart, 'ci/kind-values.yaml'),
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status, res.stderr).toBe(0);
      const secrets = parseAllDocuments(res.stdout)
        .map(
          (d) =>
            d.toJS() as {
              kind?: string;
              metadata?: { name?: string };
              spec?: {
                data?: { secretKey: string; remoteRef: { key: string; property: string } }[];
              };
            } | null,
        )
        .filter((d) => d?.kind === 'ExternalSecret');
      const holders = secrets
        .filter((d) =>
          (d?.spec?.data ?? []).some(
            (e) =>
              e.secretKey === 'TEMPORAL_PAYLOAD_KEY' &&
              e.remoteRef.key === PATH &&
              e.remoteRef.property === 'key',
          ),
        )
        .map((d) => d?.metadata?.name ?? '');
      expect(holders).toHaveLength(CLIENTS.length);
      for (const name of CLIENTS) expect(holders.some((h) => h.includes(name))).toBe(true);
    },
  );
});

describe('kind smoke Vault seeding writes an acceptable payload key (#906)', () => {
  const script = read('deploy/ci/seed-vault.sh');

  it('plans the temporal-codec kind (not the default hex one) for the key', () => {
    const plan = /node --input-type=module - <<'JS'\n([\s\S]*?)\nJS\n/.exec(script)?.[1];
    expect(plan).toBeDefined();
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', plan ?? ''], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
    const rows = res.stdout
      .split('\n')
      .filter((l) => l.startsWith(`${PATH}\t`))
      .map((l) => l.split('\t'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.slice(1)).toEqual(['key', 'temporal-codec']);
    // Every other secretEnv keeps the default kind.
    expect(res.stdout).toMatch(/\trandom\n/);
  });

  it('the temporal-codec case writes <keyId>:<base64 of 32 bytes>', () => {
    const body = /temporal-codec\) [^\n]*\n([\s\S]*?);;/.exec(script)?.[1];
    expect(body).toBeDefined();
    const line = /v="(k1:\$\(openssl rand -base64 32\))"/.exec(body ?? '');
    expect(line).not.toBeNull();
    const res = spawnSync('bash', ['-c', `v="${line?.[1] ?? ''}"; printf %s "$v"`], {
      encoding: 'utf8',
    });
    const [id, b64] = res.stdout.split(':');
    expect(id).toBe('k1');
    expect(Buffer.from(b64 ?? '', 'base64')).toHaveLength(32);
    // Masked in the CI log, whole value and key part.
    expect(body).toContain('mask "$v"');
    expect(body).toContain('mask "${v#k1:}"');
  });
});

describe('TEMPORAL_PAYLOAD_STRICT in the chart (#946 step 4 guards)', () => {
  const kind = ['-f', join(chart, 'ci/kind-values.yaml')];
  const SERVICES = ['agent-runtime', 'agent-worker', 'task-scheduler'];
  const render = (...args: string[]) =>
    spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...kind, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  const strictOn = (svc: string): string[] => [
    '--set-string',
    'services.' + svc + '.env.TEMPORAL_PAYLOAD_STRICT=true',
  ];

  it('is off in Helm and Compose until the drain gate is met (flip it in the release that follows)', () => {
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      services: Record<string, { env?: Record<string, string> }>;
    };
    // One chart value feeds the three services (#946 step 5): no per-service entry in the defaults.
    for (const name of SERVICES) {
      expect(values.services[name]?.env?.['TEMPORAL_PAYLOAD_STRICT'], name).toBeUndefined();
    }
    expect(
      (parse(read('deploy/helm/magnet/values.yaml')) as { temporalPayload: { strict: boolean } })
        .temporalPayload.strict,
    ).toBe(false);
    expect(read('deploy/compose/services.generated.yml')).not.toMatch(
      /TEMPORAL_PAYLOAD_STRICT: '(true|1)'/,
    );
  });

  it.skipIf(!helmAvailable && !helmRequired)(
    'renders with strict on for all three services',
    () => {
      const res = render(...SERVICES.flatMap(strictOn));
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('TEMPORAL_PAYLOAD_STRICT');
    },
  );

  it.skipIf(!helmAvailable && !helmRequired).each(SERVICES)(
    'refuses strict on %s without a TEMPORAL_PAYLOAD_KEY',
    (svc) => {
      const res = render(
        ...strictOn(svc),
        '--set',
        'services.' + svc + '.secretEnv.TEMPORAL_PAYLOAD_KEY=null',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('service ' + svc + ' sets TEMPORAL_PAYLOAD_STRICT to true');
    },
  );

  it.skipIf(!helmAvailable && !helmRequired)(
    'refuses strict anywhere while policy-guard has no key (approvals would never resolve)',
    () => {
      const res = render(
        ...strictOn('agent-runtime'),
        '--set',
        'services.policy-guard.secretEnv.TEMPORAL_PAYLOAD_KEY=null',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('policy-guard has no TEMPORAL_PAYLOAD_KEY');
    },
  );

  it.skipIf(!helmAvailable && !helmRequired)(
    'accepts a disabled policy-guard and a key given as plain env',
    () => {
      const res = render(
        ...strictOn('agent-runtime'),
        '--set',
        'services.policy-guard.enabled=false',
      );
      expect(res.status, res.stderr).toBe(0);
    },
  );

  it.skipIf(!helmAvailable && !helmRequired).each([' true', 'true ', ' TRUE\t', ' 1'])(
    'trims the flag like the service does: %j on a service without a key is refused',
    (flag) => {
      const res = render(
        '--set-string',
        'services.agent-worker.env.TEMPORAL_PAYLOAD_STRICT=' + flag,
        '--set',
        'services.agent-worker.secretEnv.TEMPORAL_PAYLOAD_KEY=null',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('service agent-worker sets TEMPORAL_PAYLOAD_STRICT to true');
    },
  );

  it.skipIf(!helmAvailable && !helmRequired)(
    "a padded ' true' still triggers the policy-guard key check",
    () => {
      const res = render(
        '--set-string',
        'services.agent-runtime.env.TEMPORAL_PAYLOAD_STRICT= true',
        '--set',
        'services.policy-guard.secretEnv.TEMPORAL_PAYLOAD_KEY=null',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('policy-guard has no TEMPORAL_PAYLOAD_KEY');
    },
  );

  it.skipIf(!helmAvailable && !helmRequired).each(SERVICES)(
    'a TEMPORAL_PAYLOAD_KEY marked optional on %s does not count as present',
    (svc) => {
      const res = render(
        ...strictOn(svc),
        '--set',
        'services.' + svc + '.secretEnv.TEMPORAL_PAYLOAD_KEY.optional=true',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('service ' + svc + ' sets TEMPORAL_PAYLOAD_STRICT to true');
    },
  );

  it.skipIf(!helmAvailable && !helmRequired)(
    'an optional policy-guard key does not satisfy the policy-guard check',
    () => {
      const res = render(
        ...strictOn('agent-runtime'),
        '--set',
        'services.policy-guard.secretEnv.TEMPORAL_PAYLOAD_KEY.optional=true',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('policy-guard has no TEMPORAL_PAYLOAD_KEY');
    },
  );
});
