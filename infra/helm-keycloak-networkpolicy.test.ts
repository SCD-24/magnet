import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

type Selector = {
  matchLabels?: Record<string, string>;
  matchExpressions?: { key: string; operator: string; values: string[] }[];
};
type Peer = { podSelector?: Selector; namespaceSelector?: Selector; ipBlock?: unknown };
type Rule = { from?: Peer[]; ports?: { protocol: string; port: number }[] };
type Doc = {
  kind?: string;
  metadata?: { name?: string };
  spec?: {
    podSelector?: Selector;
    policyTypes?: string[];
    ingress?: Rule[];
    template?: { metadata?: { labels?: Record<string, string> } };
  };
};

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart (the unit job installs helm and builds the chart dependencies).
const helmRequired = process.env['CI'] === 'true';

const selfhost = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'keycloak.externalUrl=https://sso.example.com/auth',
];

function renderAll(release: string, ...args: string[]): Doc[] {
  const res = spawnSync('helm', ['template', release, chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null && typeof d === 'object');
}
const keycloakPolicies = (docs: Doc[], release = 'magnet'): Doc[] =>
  docs.filter((d) => d.kind === 'NetworkPolicy' && d.metadata?.name === release + '-keycloak');

describe('Keycloak NetworkPolicy (#933, part of #919)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    networkPolicy: {
      keycloak: {
        enabled: boolean;
        httpPort: number;
        allowedServices: string[];
        extraIngress: unknown[];
        ingressController: { namespace: string };
      };
    };
    services: Record<string, { env?: Record<string, string> }>;
  };

  it('is on by default, allows only the OIDC clients and has no extra ingress', () => {
    const kc = values.networkPolicy.keycloak;
    expect(kc.enabled).toBe(true);
    expect(kc.httpPort).toBe(8080);
    expect(kc.extraIngress).toEqual([]);
    expect(kc.ingressController.namespace).toBe('traefik');
    // The allow list is exactly the services whose OIDC_ISSUER defaults to the in-cluster Keycloak.
    const oidc = Object.entries(values.services)
      .filter(([, s]) => s.env?.OIDC_ISSUER?.startsWith('http://keycloak:8080/'))
      .map(([name]) => name)
      .sort();
    expect([...kc.allowedServices].sort()).toEqual(oidc);
  });

  it('has the schema keys', () => {
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
      properties: { networkPolicy: { properties: { keycloak: { properties: object } } } };
    };
    expect(Object.keys(schema.properties.networkPolicy.properties.keycloak.properties)).toEqual([
      'enabled',
      'httpPort',
      'ingressController',
      'allowedServices',
      'extraIngress',
    ]);
  });

  it.runIf(helmRequired)('has helm and the chart dependencies in CI', () => {
    expect(helmAvailable, 'run deploy/ci/helm-deps.sh after setup-helm').toBe(true);
  });

  describe.skipIf(!helmAvailable)('helm template (needs helm and `deploy/ci/helm-deps.sh`)', () => {
    it.each([
      ['default names', 'magnet', []],
      ['another release name', 'acme', []],
      ['nameOverride', 'acme', ['--set', 'keycloak.nameOverride=sso']],
      ['fullnameOverride', 'acme', ['--set', 'keycloak.fullnameOverride=idp']],
    ])(
      'selects exactly the rendered Keycloak pods and is Ingress-only (%s)',
      (_label, release, extra) => {
        const docs = renderAll(release, ...selfhost, ...extra);
        const [policy, ...rest] = keycloakPolicies(docs, release);
        expect(rest).toHaveLength(0);
        expect(policy?.spec?.policyTypes).toEqual(['Ingress']);
        // The StatefulSet is found by its image, not by the name the policy would be derived from.
        const sts = docs.filter(
          (d) =>
            d.kind === 'StatefulSet' &&
            JSON.stringify(d.spec?.template?.spec ?? {}).includes('quay.io/keycloak/keycloak'),
        );
        expect(sts).toHaveLength(1);
        const podLabels = sts[0]?.spec?.template?.metadata?.labels ?? {};
        expect(Object.keys(podLabels).length).toBeGreaterThan(0);
        const want = policy?.spec?.podSelector?.matchLabels ?? {};
        expect(policy?.spec?.podSelector?.matchExpressions).toBeUndefined();
        expect(Object.keys(want).length).toBeGreaterThan(0);
        for (const [k, v] of Object.entries(want)) expect(podLabels[k]).toBe(v);
        expect(want['app.kubernetes.io/instance']).toBe(release);
      },
    );

    it('keeps the front-door rule for a self-host install without an Ingress (ingress.enabled=false)', () => {
      const [policy] = keycloakPolicies(renderAll('magnet', ...selfhost));
      const first = policy?.spec?.ingress?.[0];
      expect(first?.ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
      expect(first?.from?.[0]?.namespaceSelector?.matchLabels).toEqual({
        'kubernetes.io/metadata.name': 'traefik',
      });
    });

    it('drops the front-door rule only when the controller namespace is emptied', () => {
      const [policy] = keycloakPolicies(
        renderAll(
          'magnet',
          ...selfhost,
          '--set',
          'networkPolicy.keycloak.ingressController.namespace=',
        ),
      );
      expect(JSON.stringify(policy?.spec?.ingress)).not.toContain('traefik');
      expect(policy?.spec?.ingress).toHaveLength(2);
    });

    it('allows the ingress controller, the OIDC clients and Keycloak itself; nothing open to all', () => {
      const [policy] = keycloakPolicies(
        renderAll(
          'magnet',
          ...selfhost,
          '--set',
          'ingress.enabled=true',
          '--set',
          'ingress.host=x.example.com',
        ),
      );
      const rules = policy?.spec?.ingress ?? [];
      // Every rule has a non-empty `from`: a rule without one would allow every source.
      for (const rule of rules) expect(rule.from?.length ?? 0).toBeGreaterThan(0);
      expect(rules).toHaveLength(3);
      const [controller, clients, self] = rules;
      expect(controller?.ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
      expect(controller?.from).toEqual([
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } },
          podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } },
        },
      ]);
      expect(clients?.ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
      const sel = clients?.from?.[0]?.podSelector;
      // No namespaceSelector: same namespace only.
      expect(clients?.from?.[0]?.namespaceSelector).toBeUndefined();
      expect(sel?.matchLabels).toEqual({
        'app.kubernetes.io/instance': 'magnet',
        'app.kubernetes.io/part-of': 'magnet',
      });
      const [expr, ...otherExprs] = sel?.matchExpressions ?? [];
      expect(otherExprs).toHaveLength(0);
      expect(expr?.key).toBe('app.kubernetes.io/name');
      expect(expr?.operator).toBe('In');
      expect([...(expr?.values ?? [])].sort()).toEqual([
        'event-ingestion',
        'keycloak-realm-security',
        'platform-api',
        'policy-guard',
      ]);
      expect(self?.ports).toBeUndefined();
      expect(self?.from).toEqual([
        {
          podSelector: {
            matchLabels: {
              'app.kubernetes.io/name': 'keycloak',
              'app.kubernetes.io/instance': 'magnet',
            },
          },
        },
      ]);
    });

    it('does not name the management port (9000) in any default rule', () => {
      const [policy] = keycloakPolicies(
        renderAll(
          'magnet',
          ...selfhost,
          '--set',
          'ingress.enabled=true',
          '--set',
          'ingress.host=x.example.com',
        ),
      );
      for (const rule of policy?.spec?.ingress ?? [])
        for (const p of rule.ports ?? []) expect(p.port).not.toBe(9000);
    });

    it('omits the hook caller without realmSecurity', () => {
      const [policy] = keycloakPolicies(
        renderAll('magnet', ...selfhost, '--set', 'realmSecurity.enabled=false'),
      );
      expect(policy?.spec?.ingress).toHaveLength(3);
      expect(JSON.stringify(policy?.spec?.ingress)).not.toContain('keycloak-realm-security');
    });

    it('appends extraIngress as given, for example Prometheus on the management port', () => {
      const extra = {
        from: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } },
            podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus' } },
          },
        ],
        ports: [{ protocol: 'TCP', port: 9000 }],
      };
      const [policy] = keycloakPolicies(
        renderAll(
          'magnet',
          ...selfhost,
          '--set-json',
          `networkPolicy.keycloak.extraIngress=${JSON.stringify([extra])}`,
        ),
      );
      const rules = policy?.spec?.ingress ?? [];
      expect(rules[rules.length - 1]).toEqual(extra);
    });

    it('refuses an extraIngress rule with an unknown key (schema)', () => {
      const res = spawnSync(
        'helm',
        [
          'template',
          'magnet',
          chart,
          ...selfhost,
          '--set-json',
          'networkPolicy.keycloak.extraIngress=[{"from":[{}],"bogus":1}]',
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('bogus');
    });

    it('refuses an empty peer in extraIngress `from` (schema, #917)', () => {
      const res = spawnSync(
        'helm',
        [
          'template',
          'magnet',
          chart,
          ...selfhost,
          '--set-json',
          'networkPolicy.keycloak.extraIngress=[{"from":[{}],"ports":[{"port":9000}]}]',
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('extraIngress');
    });

    it('refuses an extraIngress rule without `from` (schema)', () => {
      const res = spawnSync(
        'helm',
        [
          'template',
          'magnet',
          chart,
          ...selfhost,
          '--set-json',
          'networkPolicy.keycloak.extraIngress=[{"ports":[{"port":9000}]}]',
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('from');
    });

    it('renders nothing when disabled or when Keycloak is off', () => {
      expect(
        keycloakPolicies(
          renderAll('magnet', ...selfhost, '--set', 'networkPolicy.keycloak.enabled=false'),
        ),
      ).toHaveLength(0);
      expect(keycloakPolicies(renderAll('magnet', '--set', 'keycloak.enabled=false'))).toHaveLength(
        0,
      );
    });
  });
});
