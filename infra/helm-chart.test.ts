import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const chart = fileURLToPath(new URL('../deploy/helm/magnet', import.meta.url));
const read = (rel: string): string => readFileSync(join(chart, rel), 'utf8');

function templateFiles(dir = 'templates'): string[] {
  return readdirSync(join(chart, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = join(dir, entry.name);
    return entry.isDirectory() ? templateFiles(rel) : [rel];
  });
}

const count = (text: string, token: string): number => text.split(token).length - 1;

describe('magnet umbrella chart (static checks)', () => {
  it('pins every dependency exactly and gates it with a condition', () => {
    const meta = parse(read('Chart.yaml')) as {
      dependencies: { name: string; version: string; condition: string }[];
    };
    expect(meta.dependencies.map((d) => d.name)).toEqual(['temporal', 'keycloakx', 'spire']);
    for (const dep of meta.dependencies) {
      expect(dep.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(dep.condition).toMatch(/\.enabled$/);
    }
  });

  it('has balanced template delimiters in every template', () => {
    for (const file of templateFiles()) {
      const text = read(file);
      expect(count(text, '{{'), file).toBe(count(text, '}}'));
    }
  });

  it('never renders a kind: Secret object', () => {
    for (const file of templateFiles()) {
      expect(read(file), file).not.toMatch(/^\s*kind:\s*Secret\s*$/m);
    }
  });

  it('orders hooks -20 / -10 / 0 with the right delete policies', () => {
    const helpers = read('templates/_helpers.tpl');
    expect(helpers).toContain('"helm.sh/hook": {{ default "pre-install,pre-upgrade" .events }}');
    expect(helpers).toContain('"weight" -20 "policy" "before-hook-creation,hook-succeeded"');
    // Owner: ESO garbage-collects the DSN Secrets together with the deleted hook ExternalSecret.
    expect(helpers).toContain('creationPolicy: Owner');
    const bootstrap = read('templates/hooks/db-bootstrap-job.yaml');
    expect(bootstrap).toContain('"weight" -10 "policy" "before-hook-creation,hook-succeeded"');
    expect(bootstrap).toContain('/app/infra/postgres/init/01-databases.sh');
    const migrate = read('templates/hooks/migrate-job.yaml');
    expect(migrate).toContain('"weight" 0 "policy" "before-hook-creation,hook-succeeded"');
    for (const job of [bootstrap, migrate]) expect(job).toContain('backoffLimit: 6');
    expect(read('templates/hooks/externalsecrets-hooks.yaml')).toContain('"hook" true');
  });

  it('cleans up ExternalSecrets/Secrets in a least-privilege post-delete hook', () => {
    const job = read('templates/hooks/cleanup-job.yaml');
    expect(job).not.toContain('replace');
    expect(count(job, '(dict "events" "post-delete" ')).toBe(4);
    expect(job).toContain('"weight" -5 "policy" "before-hook-creation,hook-succeeded"');
    expect(job).toContain('"weight" 0 "policy" "before-hook-creation,hook-succeeded"');
    expect(job).toContain('resources: ["externalsecrets"]');
    expect(job).toContain('resources: ["secrets"]');
    expect(count(job, 'resources: [')).toBe(2);
    expect(job).not.toContain('ClusterRole');
    expect(job).not.toMatch(/^\s*env:/m);
    expect(job).not.toContain('secretKeyRef');
    const base = parse(readFileSync(join(chart, '../values.base.yaml'), 'utf8')) as {
      cleanup: { image: { digest: string; pullPolicy: string } };
    };
    expect(base.cleanup.image.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(base.cleanup.image.pullPolicy).toBe('IfNotPresent');
  });

  it('truncates cleanup hook names to 63 chars and documents image mirroring', () => {
    expect(read('templates/_helpers.tpl')).toContain('define "magnet.cleanupName"');
    expect(read('templates/_helpers.tpl')).toContain(
      '(dict "root" . "suffix" "uninstall-cleanup")',
    );
    for (const file of ['templates/hooks/cleanup-job.yaml', 'templates/NOTES.txt']) {
      expect(read(file), file).not.toContain('.Release.Name }}-uninstall-cleanup');
      expect(read(file), file).not.toContain('printf "%s-uninstall-cleanup" .Release.Name');
    }
    const enabled = (rel: string): unknown =>
      (parse(read(rel)) as { cleanup?: { enabled?: boolean } }).cleanup?.enabled;
    for (const rel of [
      'values.yaml',
      'values-saas.yaml',
      'values-selfhost.yaml',
      'ci/kind-values.yaml',
    ]) {
      expect(enabled(rel), rel).toBe(true);
    }
    const schema = JSON.parse(read('values.schema.json')) as object;
    const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
    const values = parse(read('values.yaml')) as { cleanup: { image: unknown } };
    values.cleanup.image = {
      repository: 'mirror.example.com/kubectl',
      tag: 'v1.33.4',
      digest: 'sha256:' + 'a'.repeat(64),
    };
    expect(validate(values)).toBe(true);
    const readme = read('README.md');
    expect(readme).toContain('cleanup.image.repository');
    expect(readme).toContain('cleanup.enabled=false');
  });

  it('builds release-scoped names in one helper within the 63-char budget', () => {
    const helpers = read('templates/_helpers.tpl');
    expect(helpers).toContain('define "magnet.releaseScopedName"');
    // Budget read from the helper: release part + "-" + suffix must fit 63 for the longest allowed suffix
    // and for "uninstall-cleanup" (45 release chars + 18 = 63).
    const budget = /trunc \(int \(sub (\d+) \(len \.suffix\)\)\)/.exec(helpers);
    const maxSuffix = /gt \(len \.suffix\) (\d+)/.exec(helpers);
    expect(budget, 'truncation budget').not.toBeNull();
    expect(maxSuffix, 'suffix limit').not.toBeNull();
    expect(Number(budget?.[1]) + 1).toBe(63);
    expect(Number(budget?.[1]) - Number(maxSuffix?.[1])).toBeGreaterThanOrEqual(20);
    // Trailing '-' and '.' are stripped so a truncated dotted release name stays a valid DNS name.
    expect(helpers).toContain('regexReplaceAll "[-.]+$"');
    const bad = [/\.Release\.Name \}\}-/, /printf "%s-[^"]*" \$?\.Release\.Name/];
    for (const file of templateFiles().filter((f) => !f.endsWith('_helpers.tpl'))) {
      for (const re of bad) expect(read(file), file).not.toMatch(re);
    }
  });

  it('limits service names to 32 chars of lowercase DNS label in both schemas', () => {
    const values = JSON.parse(read('values.schema.json')) as object;
    const validateValues = new Ajv({ allErrors: true, strict: false }).compile(values);
    const current = parse(read('values.yaml')) as { services: Record<string, unknown> };
    expect(validateValues(current)).toBe(true);
    const first = Object.values(current.services)[0];
    for (const key of ['a'.repeat(33), 'Upper', 'trailing-']) {
      expect(validateValues({ ...current, services: { [key]: first } }), key).toBe(false);
    }

    const manifestPath = fileURLToPath(new URL('../deploy/services.schema.json', import.meta.url));
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as object;
    const validateManifest = new Ajv({ allErrors: true, strict: false }).compile(manifest);
    const servicesYaml = parse(
      readFileSync(fileURLToPath(new URL('../deploy/services.yaml', import.meta.url)), 'utf8'),
    ) as { services: { name: string }[] };
    expect(validateManifest(servicesYaml)).toBe(true);
    for (const name of ['a'.repeat(33), 'Upper', 'trailing-']) {
      const services = [{ ...servicesYaml.services[0], name }, ...servicesYaml.services.slice(1)];
      expect(validateManifest({ services }), name).toBe(false);
    }
  });

  it('validates the generated values.yaml against values.schema.json', () => {
    const schema = JSON.parse(read('values.schema.json')) as object;
    const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
    const ok = validate(parse(read('values.yaml')));
    expect(validate.errors ?? []).toEqual([]);
    expect(ok).toBe(true);
  });

  it('opts exactly the Compose-insecure services into MAGNET_INSECURE_DEV_AUTH via insecureDevAuth.services', () => {
    const manifest = parse(
      readFileSync(fileURLToPath(new URL('../deploy/services.yaml', import.meta.url)), 'utf8'),
    ) as {
      services: {
        name: string;
        env?: Record<string, string>;
        compose?: { env?: Record<string, string> };
        deploy: { kubernetes: boolean };
      }[];
    };
    const composeSet = manifest.services
      .filter((s) => s.deploy.kubernetes && s.compose?.env?.MAGNET_INSECURE_DEV_AUTH === '1')
      .map((s) => s.name)
      .sort();
    expect(composeSet.length).toBeGreaterThan(0);
    const base = parse(readFileSync(join(chart, '../values.base.yaml'), 'utf8')) as {
      insecureDevAuth: { services: string[] };
    };
    expect([...base.insecureDevAuth.services].sort()).toEqual(composeSet);
    // Never a services.yaml default: the Helm opt-in must go away once mTLS is wired.
    for (const s of manifest.services) {
      expect(s.env ?? {}, s.name).not.toHaveProperty('MAGNET_INSECURE_DEV_AUTH');
    }
    const generated = parse(read('values.yaml')) as {
      services: Record<string, { env?: Record<string, string>; mtls?: unknown }>;
    };
    for (const [name, svc] of Object.entries(generated.services)) {
      expect(svc.env ?? {}, name).not.toHaveProperty('MAGNET_INSECURE_DEV_AUTH');
    }
    // Opt-in only for services that exist in the chart and have no Helm mTLS wiring.
    for (const name of base.insecureDevAuth.services) {
      expect(generated.services, name).toHaveProperty(name);
      expect(generated.services[name], name).not.toHaveProperty('mtls');
    }
    for (const [name, svc] of Object.entries(generated.services)) {
      if (svc.mtls !== undefined) expect(base.insecureDevAuth.services, name).not.toContain(name);
    }
    expect(read('templates/_helpers.tpl')).toContain('MAGNET_INSECURE_DEV_AUTH');
  });

  it('production overlay has no insecureDevAuth services and the chart rejects them under requireDigest', () => {
    const saas = parse(read('values-saas.yaml')) as { insecureDevAuth?: { services?: string[] } };
    expect(saas.insecureDevAuth?.services).toEqual([]);
    const helpers = read('templates/_helpers.tpl');
    expect(helpers).toContain('$root.Values.global.requireDigest');
    expect(helpers).toContain(
      'MAGNET_INSECURE_DEV_AUTH is not allowed for %s when global.requireDigest=true (production)',
    );
  });

  it('rejects literal values under services.*.secretEnv', () => {
    const schema = JSON.parse(read('values.schema.json')) as object;
    const validate = new Ajv({ strict: false }).compile(schema);
    const values = parse(read('values.yaml')) as {
      services: Record<string, { secretEnv: Record<string, unknown> }>;
    };
    values.services['platform-api']!.secretEnv.DATABASE_URL = 'postgres://x';
    expect(validate(values)).toBe(false);
  });
});
