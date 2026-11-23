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

  type ManifestService = {
    name: string;
    language: string;
    env?: Record<string, string>;
    helmEnv?: Record<string, string>;
    compose?: { env?: Record<string, string> };
    deploy: { kubernetes: boolean };
  };
  type HelmValues = {
    insecureDevAuth?: unknown;
    services?: Record<string, { env?: Record<string, string>; mtls?: unknown }>;
  };
  const manifestServices = (): ManifestService[] =>
    (
      parse(
        readFileSync(fileURLToPath(new URL('../deploy/services.yaml', import.meta.url)), 'utf8'),
      ) as { services: ManifestService[] }
    ).services;
  const nodeServices = (): string[] =>
    manifestServices()
      .filter((s) => s.deploy.kubernetes && s.language === 'node')
      .map((s) => s.name);
  const overlays = ['values-saas.yaml', 'values-selfhost.yaml', 'ci/kind-values.yaml'];

  it('never sets MAGNET_INSECURE_DEV_AUTH in Helm values or overlays (Compose still may)', () => {
    const manifest = manifestServices();
    const set = manifest.filter(
      (s) => s.compose?.env?.MAGNET_INSECURE_DEV_AUTH === '${MAGNET_INSECURE_DEV_AUTH:-}',
    );
    expect(set.length).toBeGreaterThan(0);
    for (const s of manifest) {
      expect(s.env ?? {}, s.name).not.toHaveProperty('MAGNET_INSECURE_DEV_AUTH');
      expect(s.helmEnv ?? {}, s.name).not.toHaveProperty('MAGNET_INSECURE_DEV_AUTH');
    }
    const base = parse(readFileSync(join(chart, '../values.base.yaml'), 'utf8')) as HelmValues;
    expect(base).not.toHaveProperty('insecureDevAuth');
    for (const rel of ['values.yaml', ...overlays]) {
      const values = parse(read(rel)) as HelmValues;
      expect(values, rel).not.toHaveProperty('insecureDevAuth');
      for (const [name, svc] of Object.entries(values.services ?? {})) {
        expect(svc.env ?? {}, `${rel} ${name}`).not.toHaveProperty('MAGNET_INSECURE_DEV_AUTH');
      }
    }
  });

  it('gives every Node service an mtls block in the generated values', () => {
    const generated = parse(read('values.yaml')) as HelmValues;
    const names = nodeServices();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(generated.services?.[name], name).toHaveProperty('mtls');
  });

  it('defaults optional MAGNET_ADMIN_EMAILS to empty for platform-api and agent-registry only', () => {
    const generated = parse(read('values.yaml')) as HelmValues;
    for (const s of manifestServices()) {
      const has = s.name === 'platform-api' || s.name === 'agent-registry';
      if (!has) {
        expect(s.env ?? {}, s.name).not.toHaveProperty('MAGNET_ADMIN_EMAILS');
        continue;
      }
      expect(s.env, s.name).toHaveProperty('MAGNET_ADMIN_EMAILS', '');
      expect(generated.services?.[s.name]?.env, s.name).toHaveProperty('MAGNET_ADMIN_EMAILS', '');
    }
  });

  it('fails the render when a service env sets MAGNET_INSECURE_DEV_AUTH', () => {
    const helpers = read('templates/_helpers.tpl');
    expect(helpers).toContain(
      'MAGNET_INSECURE_DEV_AUTH is not allowed in Helm (service %s): inter-service caller auth is mTLS',
    );
    expect(helpers).not.toContain('insecureDevAuth');
  });

  it('runs every Node service with NODE_ENV=production in the saas and selfhost overlays only', () => {
    for (const rel of ['values-saas.yaml', 'values-selfhost.yaml']) {
      const values = parse(read(rel)) as HelmValues;
      for (const name of nodeServices()) {
        expect(values.services?.[name]?.env?.NODE_ENV, `${rel} ${name}`).toBe('production');
      }
    }
    // kind runs health-only (TEMPORAL_ADDRESS / MODEL_GATEWAY_URL blanked), which production refuses.
    for (const rel of ['values.yaml', 'ci/kind-values.yaml']) {
      const values = parse(read(rel)) as HelmValues;
      for (const [name, svc] of Object.entries(values.services ?? {})) {
        expect(svc.env ?? {}, `${rel} ${name}`).not.toHaveProperty('NODE_ENV');
      }
    }
  });

  it('enforces the VM gate on both services in Helm and Compose', () => {
    const gate = (env: Record<string, string> | undefined) => env?.EGRESS_VM_GATE_MODE;
    const base = parse(read('values.yaml')) as HelmValues;
    for (const rel of ['values.yaml', 'values-saas.yaml', 'values-selfhost.yaml']) {
      const values = rel === 'values.yaml' ? base : (parse(read(rel)) as HelmValues);
      const merged = (name: string) =>
        rel === 'values.yaml' ? values.services?.[name]?.env : renderedEnv(rel, name);
      for (const name of ['policy-guard', 'egress-proxy']) {
        expect(gate(merged(name)), `${rel} ${name}`).toBe('enforce');
      }
      expect(merged('policy-guard')?.GATE_MODE, rel).toBe('enforce');
    }
    for (const rel of ['values-saas.yaml', 'values-selfhost.yaml']) {
      expect(renderedEnv(rel, 'egress-proxy').NODE_ENV, rel).toBe('production');
    }
    const compose = parse(
      readFileSync(
        fileURLToPath(new URL('../deploy/compose/services.generated.yml', import.meta.url)),
        'utf8',
      ),
    ) as { services: Record<string, { environment?: Record<string, string> }> };
    const composeMode = (name: string) => compose.services[name]?.environment?.EGRESS_VM_GATE_MODE;
    expect(composeMode('policy-guard')).toBe('enforce');
    expect(composeMode('egress-proxy')).toBe(composeMode('policy-guard'));
    expect(compose.services['policy-guard']?.environment?.GATE_MODE).toBe('enforce');
  });

  // Rendered env of one service after `-f overlay`: maps merge per key, empty values are dropped.
  const renderedEnv = (overlay: string, name: string): Record<string, string> => {
    const base = parse(read('values.yaml')) as HelmValues;
    const over = parse(read(overlay)) as HelmValues;
    const env = { ...base.services?.[name]?.env, ...over.services?.[name]?.env };
    return Object.fromEntries(Object.entries(env).filter(([, v]) => String(v) !== ''));
  };

  it('never leaves agent-worker MODEL_GATEWAY_TLS_* without an https MODEL_GATEWAY_URL in kind', () => {
    // agent-worker config.ts refuses MODEL_GATEWAY_TLS_* unless MODEL_GATEWAY_URL is https://.
    const env = renderedEnv('ci/kind-values.yaml', 'agent-worker');
    expect(env).not.toHaveProperty('MODEL_GATEWAY_URL');
    for (const key of ['MODEL_GATEWAY_TLS_CERT', 'MODEL_GATEWAY_TLS_KEY', 'MODEL_GATEWAY_TLS_CA']) {
      expect(env, key).not.toHaveProperty(key);
    }
  });

  it('never leaves agent-worker ROUTINES_API_* set in kind (no https listener to reach)', () => {
    const env = renderedEnv('ci/kind-values.yaml', 'agent-worker');
    for (const key of [
      'ROUTINES_API_URL',
      'ROUTINES_API_TLS_CERT',
      'ROUTINES_API_TLS_KEY',
      'ROUTINES_API_TLS_CA',
    ]) {
      expect(env, key).not.toHaveProperty(key);
    }
  });

  it('exposes platform-api internal port and points agent-worker ROUTINES_API_* at it', () => {
    const values = parse(read('values.yaml')) as {
      services: Record<string, { env: Record<string, string>; ports?: Record<string, number> }>;
    };
    const api = values.services['platform-api']!;
    expect(api.ports?.internal).toBe(4001);
    expect(api.env.INTERNAL_PORT).toBe(String(api.ports?.internal));
    const worker = values.services['agent-worker']!.env;
    expect(worker.ROUTINES_API_URL).toBe('https://platform-api:4001');
    expect(worker.ROUTINES_API_TLS_CERT).toBe('/var/run/magnet/tls/tls.crt');
    expect(worker.ROUTINES_API_TLS_KEY).toBe('/var/run/magnet/tls/tls.key');
    expect(worker.ROUTINES_API_TLS_CA).toBe('/var/run/magnet/tls/bundle.pem');
  });

  it('rejects an overlay that still sets insecureDevAuth', () => {
    const schema = JSON.parse(read('values.schema.json')) as object;
    const validate = new Ajv({ strict: false }).compile(schema);
    const values = { ...(parse(read('values.yaml')) as object), insecureDevAuth: { services: [] } };
    expect(validate(values)).toBe(false);
  });

  describe('optionalCaFile', () => {
    // The chart's only optionalCaFile blocks: each guarded by `with` + `if .configMap`.
    const guarded = (text: string): string[] =>
      [...text.matchAll(/\{\{- with \$svc\.optionalCaFile \}\}([\s\S]*?)\{\{- end \}\}\n/g)].map(
        (m) => m[1] ?? '',
      );
    const values = () =>
      parse(read('values.yaml')) as {
        services: Record<string, Record<string, unknown>>;
      };
    const validate = () =>
      new Ajv({ allErrors: true, strict: false }).compile(
        JSON.parse(read('values.schema.json')) as object,
      );
    const caOn = {
      env: 'EGRESS_EXTRA_CA_CERTS',
      mountPath: '/etc/magnet/extra-ca.pem',
      configMap: 'corp-ca',
      key: 'ca.crt',
    };
    const withCa = (optionalCaFile: unknown) => {
      const v = values();
      v.services['egress-proxy'] = { ...v.services['egress-proxy'], optionalCaFile };
      return v;
    };

    it('mounts the ConfigMap key read-only and sets env only while configMap is set', () => {
      const deployment = guarded(read('templates/deployment.yaml'));
      const helpers = guarded(read('templates/_helpers.tpl'));
      expect([deployment.length, helpers.length]).toEqual([2, 1]);
      const [mount, volume] = deployment;
      const [env] = helpers;
      for (const block of [mount, volume, env]) {
        expect(block?.trimStart().startsWith('{{- if .configMap }}'), block).toBe(true);
      }
      expect(mount).toContain('mountPath: {{ .mountPath }}');
      expect(mount).toContain('subPath: {{ .key | quote }}');
      expect(mount).toContain('readOnly: true');
      expect(volume).toContain('configMap:\n            name: {{ .configMap | quote }}');
      expect(volume).toContain('- key: {{ .key | quote }}');
      expect(volume).not.toMatch(/secret|emptyDir/i);
      expect(env).toContain('- name: {{ .env }}\n  value: {{ .mountPath | quote }}');
      // Not a secret: no ExternalSecret, init-container copy or secretKeyRef for it.
      for (const file of templateFiles().filter((f) => !/deployment|_helpers/.test(f))) {
        expect(read(file), file).not.toContain('optionalCaFile');
      }
    });

    it('is off for every service in the generated values', () => {
      for (const [name, svc] of Object.entries(values().services)) {
        expect((svc.optionalCaFile as { configMap?: string })?.configMap ?? '', name).toBe('');
      }
    });

    it('accepts a ConfigMap entry and rejects a missing key, a Secret source or unknown fields', () => {
      const check = validate();
      expect(check(withCa(caOn))).toBe(true);
      expect(check(withCa({ ...caOn, configMap: '', key: '' }))).toBe(true);
      expect(check(withCa({ ...caOn, key: '' }))).toBe(false);
      expect(check(withCa({ ...caOn, secret: 'corp-ca' }))).toBe(false);
      expect(check(withCa({ ...caOn, mountPath: '/etc/magnet/' }))).toBe(false);
      expect(check(withCa({ ...caOn, configMap: 'Not_DNS' }))).toBe(false);
    });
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
