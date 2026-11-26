import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

type Rule = {
  from?: {
    podSelector?: {
      matchLabels?: Record<string, string>;
      matchExpressions?: { key: string; operator: string; values: string[] }[];
    };
  }[];
  ports?: { protocol: string; port: number }[];
};
type Policy = {
  kind: string;
  metadata: { name: string };
  spec: {
    podSelector: {
      matchLabels: Record<string, string>;
      matchExpressions?: { key: string; operator: string; values: string[] }[];
    };
    policyTypes: string[];
    ingress: Rule[];
  };
};

/** Services whose env points TEMPORAL_ADDRESS at the in-cluster frontend (the manifest is the source). */
function temporalClients(): string[] {
  const manifest = parse(read('deploy/services.yaml')) as {
    services: { name: string; deploy?: { kubernetes?: unknown }; env?: Record<string, string> }[];
  };
  return manifest.services
    .filter((s) => s.deploy?.kubernetes && s.env?.TEMPORAL_ADDRESS === 'temporal:7233')
    .map((s) => s.name)
    .sort();
}

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart: the unit job installs helm and builds the chart dependencies, and the
// no-skipped-tests gate would otherwise only notice a skip, not say why.
const helmRequired = process.env['CI'] === 'true';

function render(...args: string[]): Policy[] {
  const res = spawnSync(
    'helm',
    [
      'template',
      'magnet',
      chart,
      '--namespace',
      'magnet',
      '--show-only',
      'templates/networkpolicy-temporal.yaml',
      ...args,
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Policy | null)
    .filter((d): d is Policy => d?.kind === 'NetworkPolicy');
}

describe('Temporal frontend NetworkPolicy (#906)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    networkPolicy: {
      temporalFrontend: {
        enabled: boolean;
        allowedServices: string[];
        extraIngress: unknown[];
        extraInternalIngress: unknown[];
      };
    };
    services: Record<string, { env?: Record<string, string> }>;
  };

  it('is on by default and allows exactly the services that connect to temporal:7233', () => {
    const tf = values.networkPolicy.temporalFrontend;
    expect(tf.enabled).toBe(true);
    expect([...tf.allowedServices].sort()).toEqual(temporalClients());
    expect(tf.extraIngress).toEqual([]);
    expect(tf.extraInternalIngress).toEqual([]);
  });

  it('keeps the values.yaml TEMPORAL_ADDRESS clients equal to the allow list', () => {
    const clients = Object.entries(values.services)
      .filter(([, s]) => s.env?.TEMPORAL_ADDRESS === 'temporal:7233')
      .map(([name]) => name)
      .sort();
    expect(clients).toEqual([...values.networkPolicy.temporalFrontend.allowedServices].sort());
  });

  it('validates the values against the schema keys', () => {
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
      properties: { networkPolicy: { properties: { temporalFrontend: { properties: object } } } };
    };
    expect(
      Object.keys(schema.properties.networkPolicy.properties.temporalFrontend.properties),
    ).toEqual(['enabled', 'allowedServices', 'extraIngress', 'extraInternalIngress']);
  });

  it.runIf(helmRequired)('has helm and the chart dependencies in CI', () => {
    expect(helmAvailable, 'run deploy/ci/helm-deps.sh after setup-helm').toBe(true);
  });

  describe.skipIf(!helmAvailable)('helm template (needs helm and `deploy/ci/helm-deps.sh`)', () => {
    it('renders an Ingress-only policy on the frontend pods and one on the other Temporal services', () => {
      const [policy, internal, ...rest] = render();
      expect(rest).toHaveLength(0);
      expect(internal?.metadata.name).toBe('magnet-temporal-internal');
      expect(policy?.metadata.name).toBe('magnet-temporal-frontend');
      expect(policy?.spec.policyTypes).toEqual(['Ingress']);
      expect(policy?.spec.podSelector.matchLabels).toEqual({
        'app.kubernetes.io/name': 'temporal',
        'app.kubernetes.io/instance': 'magnet',
        'app.kubernetes.io/component': 'frontend',
      });
    });

    it('allows only the platform clients on 7233 and the Temporal pods; nothing open to all', () => {
      const [policy] = render();
      const [clients, internal, ...more] = policy?.spec.ingress ?? [];
      expect(more).toHaveLength(0);
      // Every rule has a `from` (a rule without one would allow every source).
      for (const rule of [clients, internal]) expect(rule?.from?.length ?? 0).toBeGreaterThan(0);
      expect(clients?.ports).toEqual([{ protocol: 'TCP', port: 7233 }]);
      const sel = clients?.from?.[0]?.podSelector;
      expect(sel?.matchLabels?.['app.kubernetes.io/part-of']).toBe('magnet');
      const [expr, ...otherExprs] = sel?.matchExpressions ?? [];
      expect(otherExprs).toHaveLength(0);
      expect(expr?.key).toBe('app.kubernetes.io/name');
      expect(expr?.operator).toBe('In');
      expect([...(expr?.values ?? [])].sort()).toEqual(temporalClients());
      expect(internal?.ports).toBeUndefined();
      expect(internal?.from?.[0]?.podSelector?.matchLabels).toEqual({
        'app.kubernetes.io/name': 'temporal',
        'app.kubernetes.io/instance': 'magnet',
      });
    });

    it('lets only the Temporal subchart pods reach history, matching, worker and internal-frontend', () => {
      const internal = render()[1];
      expect(internal?.spec.policyTypes).toEqual(['Ingress']);
      expect(internal?.spec.podSelector.matchLabels).toEqual({
        'app.kubernetes.io/name': 'temporal',
        'app.kubernetes.io/instance': 'magnet',
      });
      const [expr, ...otherExprs] = internal?.spec.podSelector.matchExpressions ?? [];
      expect(otherExprs).toHaveLength(0);
      expect(expr?.key).toBe('app.kubernetes.io/component');
      expect(expr?.operator).toBe('In');
      expect([...(expr?.values ?? [])].sort()).toEqual([
        'history',
        'internal-frontend',
        'matching',
        'worker',
      ]);
      expect(internal?.spec.ingress).toEqual([
        {
          from: [
            {
              podSelector: {
                matchLabels: {
                  'app.kubernetes.io/name': 'temporal',
                  'app.kubernetes.io/instance': 'magnet',
                },
              },
            },
          ],
        },
      ]);
    });

    it('selects every rendered Temporal server Deployment with some policy', () => {
      const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      expect(res.status, res.stderr).toBe(0);
      type Doc = {
        kind?: string;
        metadata?: { name?: string };
        spec?: {
          podSelector?: Policy['spec']['podSelector'];
          template?: { metadata?: { labels?: Record<string, string> } };
        };
      };
      const docs = parseAllDocuments(res.stdout).map((d) => d.toJS() as Doc | null);
      const policies = docs.filter((d) => d?.kind === 'NetworkPolicy' && d.spec?.podSelector);
      const selects = (labels: Record<string, string>): boolean =>
        policies.some((p) => {
          const sel = p?.spec?.podSelector;
          const exprs = sel?.matchExpressions ?? [];
          return (
            Object.entries(sel?.matchLabels ?? {}).every(([k, v]) => labels[k] === v) &&
            exprs.every((e) => e.operator === 'In' && e.values.includes(labels[e.key] ?? '\u0000'))
          );
        });
      const servers = docs.filter(
        (d) =>
          d?.kind === 'Deployment' &&
          d.spec?.template?.metadata?.labels?.['app.kubernetes.io/name'] === 'temporal' &&
          !['web', 'admintools'].includes(
            d.spec.template.metadata.labels['app.kubernetes.io/component'] ?? '',
          ),
      );
      const components = servers.map(
        (d) => d?.spec?.template?.metadata?.labels?.['app.kubernetes.io/component'],
      );
      expect(components.sort()).toEqual(['frontend', 'history', 'matching', 'worker']);
      for (const d of servers) {
        expect(selects(d?.spec?.template?.metadata?.labels ?? {}), d?.metadata?.name).toBe(true);
      }
    });

    it('selects the labels the rendered Temporal frontend pods and platform clients carry', () => {
      const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      expect(res.status, res.stderr).toBe(0);
      const docs = parseAllDocuments(res.stdout).map(
        (d) =>
          d.toJS() as {
            kind?: string;
            metadata?: { name?: string };
            spec?: { template?: { metadata?: { labels?: Record<string, string> } } };
          } | null,
      );
      const podLabels = (name: string): Record<string, string> | undefined =>
        docs.find((d) => d?.kind === 'Deployment' && d.metadata?.name === name)?.spec?.template
          ?.metadata?.labels;
      const frontend = podLabels('temporal-frontend');
      expect(frontend).toMatchObject({
        'app.kubernetes.io/name': 'temporal',
        'app.kubernetes.io/instance': 'magnet',
        'app.kubernetes.io/component': 'frontend',
      });
      for (const name of temporalClients()) {
        expect(podLabels(name), name).toMatchObject({
          'app.kubernetes.io/name': name,
          'app.kubernetes.io/instance': 'magnet',
          'app.kubernetes.io/part-of': 'magnet',
        });
      }
      // A service that does not talk to Temporal is not in the allow list.
      expect(temporalClients()).not.toContain('platform-api');
    });

    it('renders nothing with temporal.enabled=false or networkPolicy.temporalFrontend.enabled=false', () => {
      expect(() => render('--set', 'temporal.enabled=false')).toThrow(/could not find template/);
      expect(() =>
        render('--set-json', 'networkPolicy.temporalFrontend.extraIngress=[{"ports":[]}]'),
      ).toThrow(/from/);
      expect(() => render('--set', 'networkPolicy.temporalFrontend.enabled=false')).toThrow(
        /could not find template/,
      );
    });

    it('appends extraIngress rules and honours allowedServices', () => {
      const [policy] = render(
        '--set',
        'networkPolicy.temporalFrontend.allowedServices={task-scheduler}',
        '--set-json',
        'networkPolicy.temporalFrontend.extraIngress=[{"from":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"monitoring"}}}],"ports":[{"protocol":"TCP","port":7233}]}]',
      );
      expect(policy?.spec.ingress).toHaveLength(3);
      expect(render()[1]?.spec.ingress).toHaveLength(1);
      expect(
        policy?.spec.ingress[0]?.from?.[0]?.podSelector?.matchExpressions?.[0]?.values,
      ).toEqual(['task-scheduler']);
    });

    it('appends extraInternalIngress to the internal policy only, and requires a from', () => {
      const rule = {
        from: [
          { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } } },
        ],
        ports: [{ protocol: 'TCP', port: 9090 }],
      };
      const [frontend, internal] = render(
        '--set-json',
        `networkPolicy.temporalFrontend.extraInternalIngress=${JSON.stringify([rule])}`,
      );
      expect(internal?.spec.ingress).toHaveLength(2);
      expect(internal?.spec.ingress[1]).toEqual(rule);
      expect(frontend?.spec.ingress).toHaveLength(2);
      expect(() =>
        render('--set-json', 'networkPolicy.temporalFrontend.extraInternalIngress=[{"ports":[]}]'),
      ).toThrow(/from/);
    });

    it.each(['extraIngress', 'extraInternalIngress'])(
      'rejects an empty or null from in %s (an empty from means every source)',
      (key) => {
        for (const rules of ['[{"from":[]}]', '[{"from":null}]', '[{"from":[],"ports":[]}]']) {
          expect(() =>
            render('--set-json', `networkPolicy.temporalFrontend.${key}=${rules}`),
          ).toThrow(/from/);
        }
      },
    );

    it.each(['extraIngress', 'extraInternalIngress'])(
      'rejects an empty peer in from of %s (#917: `from: [{}]` fails at the API server)',
      (key) => {
        for (const from of ['[{}]', '[{"podSelector":{"matchLabels":{"a":"b"}}},{}]']) {
          expect(() =>
            render(
              '--set-json',
              `networkPolicy.temporalFrontend.${key}=[{"from":${from},"ports":[{"protocol":"TCP","port":7233}]}]`,
            ),
          ).toThrow(/from/);
        }
        // A peer with only unknown keys is as empty as `{}`.
        expect(() =>
          render('--set-json', `networkPolicy.temporalFrontend.${key}=[{"from":[{"bogus":1}]}]`),
        ).toThrow(/from/);
      },
    );

    it.each(['extraIngress', 'extraInternalIngress'])(
      'still accepts a peer with a podSelector, namespaceSelector or ipBlock in %s, wide selectors included (#917)',
      (key) => {
        for (const peer of [
          '{"podSelector":{}}',
          '{"namespaceSelector":{}}',
          '{"ipBlock":{"cidr":"10.0.0.0/8"}}',
          '{"namespaceSelector":{"matchLabels":{"a":"b"}},"podSelector":{"matchLabels":{"c":"d"}}}',
        ]) {
          expect(() =>
            render('--set-json', `networkPolicy.temporalFrontend.${key}=[{"from":[${peer}]}]`),
          ).not.toThrow();
        }
      },
    );

    it('stays within 63 chars for a long release name', () => {
      const name = 'magnet-release-name-that-is-exactly-fifty-three-chars';
      const res = spawnSync(
        'helm',
        ['template', name, chart, '--show-only', 'templates/networkpolicy-temporal.yaml'],
        { encoding: 'utf8' },
      );
      expect(res.status, res.stderr).toBe(0);
      const policies = parseAllDocuments(res.stdout).map((d) => d.toJS() as Policy);
      expect(policies).toHaveLength(2);
      for (const policy of policies) {
        expect(policy.metadata.name.length).toBeLessThanOrEqual(63);
        expect(policy.spec.podSelector.matchLabels['app.kubernetes.io/instance']).toBe(name);
      }
    });
  });
});
