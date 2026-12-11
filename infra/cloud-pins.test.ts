import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Drift guard for #786: the Cloud path (Helm chart, OpenTofu) must run the component versions that
// Docker Compose runs. Bump docker-compose.yml, then bump the Helm / OpenTofu pins to match.

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const compose = parse(read('../docker-compose.yml')) as {
  services: Record<string, { image?: string }>;
};

/** Every image of docker-compose.yml whose repository path ends with `repo`, as its tag. */
function composeTags(repo: string): string[] {
  const tags = Object.values(compose.services)
    .map((service) => service.image ?? '')
    .filter((image) => image.split(/[:@]/)[0]?.endsWith(repo))
    .map((image) => image.slice(image.indexOf(':') + 1).split('@')[0] ?? '');
  expect(tags.length, `no ${repo} image in docker-compose.yml`).toBeGreaterThan(0);
  return tags;
}

/** The one tag Compose runs for `repo`; fails if its services disagree. */
function composeTag(repo: string): string {
  const tags = [...new Set(composeTags(repo))];
  expect(tags, `docker-compose.yml runs several ${repo} versions`).toHaveLength(1);
  return tags[0] ?? '';
}

/** Default of an OpenTofu `variable "name"` block. */
function tofuDefault(file: string, name: string): string {
  const text = read(file);
  const block = text.match(new RegExp(`variable "${name}" \\{[^}]*\\}`))?.[0] ?? '';
  const value = block.match(/default\s*=\s*"([^"]*)"/)?.[1];
  expect(value, `${file}: no default for ${name}`).toBeDefined();
  return value ?? '';
}

interface Dependency {
  name: string;
  version: string;
}
const chartMeta = parse(read('../deploy/helm/magnet/Chart.yaml')) as { dependencies: Dependency[] };
const chartLock = parse(read('../deploy/helm/magnet/Chart.lock')) as { dependencies: Dependency[] };
const chartVersion = (deps: Dependency[], name: string): string | undefined =>
  deps.find((dep) => dep.name === name)?.version;

// App (server image) version each pinned subchart ships by default (`helm show chart`). Neither
// subchart gets an image override, so the chart pin IS the server version. Bumping Compose without
// moving the chart pin (and this table) makes the tests below fail.
const CHART_APP_VERSION: Record<string, Record<string, string>> = {
  temporal: { '1.9.0': '1.32.3' },
  spire: { '0.31.0': '1.16.0' },
};

describe('cloud path pins match docker-compose.yml (#786)', () => {
  it('runs the Temporal server version of Compose via the Helm subchart', () => {
    const version = chartVersion(chartMeta.dependencies, 'temporal') ?? '';
    expect(CHART_APP_VERSION.temporal?.[version], `temporal chart ${version}`).toBe(
      composeTag('temporalio/server'),
    );
    // admin-tools runs the schema job; the subchart defaults it to the server version.
    expect(composeTag('temporalio/admin-tools')).toBe(composeTag('temporalio/server'));
  });

  it('runs the SPIRE version of Compose via the Helm subchart', () => {
    const version = chartVersion(chartMeta.dependencies, 'spire') ?? '';
    expect(CHART_APP_VERSION.spire?.[version], `spire chart ${version}`).toBe(
      composeTag('spiffe/spire-agent'),
    );
    expect(composeTag('spiffe/spire-agent')).toBe(composeTag('magnet/spire-server-dev'));
  });

  it('keeps Chart.lock on the pinned subchart versions', () => {
    for (const dep of chartMeta.dependencies) {
      expect(chartVersion(chartLock.dependencies, dep.name), `Chart.lock ${dep.name}`).toBe(
        dep.version,
      );
    }
  });

  it('pins the Keycloak image to the Compose version', () => {
    const values = parse(read('../deploy/helm/values.base.yaml')) as {
      keycloak: { image: { tag: string } };
    };
    const generated = parse(read('../deploy/helm/magnet/values.yaml')) as typeof values;
    expect(values.keycloak.image.tag).toBe(composeTag('keycloak/keycloak'));
    expect(generated.keycloak.image.tag).toBe(values.keycloak.image.tag);
  });

  it('installs the Vault server version of Compose through OpenTofu', () => {
    expect(tofuDefault('./tofu/providers/none/variables.tf', 'vault_image_tag')).toBe(
      composeTag('hashicorp/vault'),
    );
    expect(read('./tofu/providers/none/main.tf')).toMatch(
      /name\s*=\s*"server\.image\.tag"\s*\n\s*value\s*=\s*var\.vault_image_tag/,
    );
  });

  it('runs one Kubernetes minor on every provider and in the kubectl hook image', () => {
    const eks = /cluster_version\s*=\s*"(\d+\.\d+)"/.exec(
      read('./tofu/providers/aws/main.tf'),
    )?.[1];
    const k3s = /^v(\d+\.\d+)\.\d+\+k3s\d+$/.exec(
      tofuDefault('./tofu/providers/hetzner/variables.tf', 'k3s_version'),
    )?.[1];
    expect(eks, 'aws cluster_version').toBe('1.35');
    expect(k3s, 'hetzner k3s_version').toBe(eks);
    // EKS has no Amazon Linux 2 AMIs from 1.33 on.
    expect(read('./tofu/providers/aws/main.tf')).toContain(
      'ami_type       = "AL2023_x86_64_STANDARD"',
    );

    const base = parse(read('../deploy/helm/values.base.yaml')) as {
      cleanup: { image: { tag: string; digest: string } };
    };
    const generated = parse(read('../deploy/helm/magnet/values.yaml')) as typeof base;
    expect(/^v(\d+\.\d+)\./.exec(base.cleanup.image.tag)?.[1], 'cleanup kubectl tag').toBe(eks);
    expect(generated.cleanup.image).toMatchObject(base.cleanup.image);
    expect(read('../deploy/helm/magnet/README.md')).toContain(`\`${base.cleanup.image.tag}\``);
  });

  it('pins the cluster add-on charts and serves the ClusterSecretStore on external-secrets.io/v1', () => {
    const vars = './tofu/modules/cluster/variables.tf';
    const pins = {
      traefik_chart_version: '42.4.3',
      cert_manager_chart_version: 'v1.21.3',
      external_secrets_chart_version: '2.15.0',
    };
    const readme = read('./tofu/modules/cluster/README.md');
    for (const [name, version] of Object.entries(pins)) {
      expect(tofuDefault(vars, name), name).toBe(version);
      expect(readme, `cluster README lists ${version}`).toContain(`\`${version}\``);
    }
    expect(tofuDefault('./tofu/modules/postgres/variables.tf', 'cnpg_chart_version')).toBe(
      '0.29.2',
    );
    // ESO 2.x no longer serves v1beta1.
    expect(read('./tofu/modules/cluster/charts/cluster-secret-store/templates/store.yaml')).toMatch(
      /^apiVersion: external-secrets\.io\/v1\n/,
    );
  });

  it('runs Traefik, not the retired ingress-nginx, under one class and Service name (#851)', () => {
    const cluster = read('./tofu/modules/cluster/main.tf');
    expect(cluster).toMatch(/resource "helm_release" "traefik" \{/);
    expect(cluster).toContain('repository       = "https://traefik.github.io/charts"');
    expect(cluster).not.toMatch(/ingress[-_]nginx/);
    for (const provider of ['aws', 'gcp']) {
      const main = read(`./tofu/providers/${provider}/main.tf`);
      expect(main, `${provider} reads the Traefik Service`).toMatch(
        /name\s*=\s*"traefik"\s+namespace\s*=\s*"traefik"/,
      );
      expect(main, provider).not.toContain('ingress-nginx');
    }
    // Plain HTTP must redirect to HTTPS (ingress-nginx did by default; Traefik does not), with the ACME
    // http01 path bypassed so cert-manager still validates. The chart key is ports.web.http.redirections.
    const traefik = /resource "helm_release" "traefik" \{[\s\S]*?\n\}\n/.exec(cluster)?.[0] ?? '';
    const traefikSet = (name: string) =>
      new RegExp(
        `set \\{\\s*name\\s*=\\s*"${name.replace(/\./g, '\\.')}"\\s*value\\s*=\\s*"([^"]*)"`,
      ).exec(traefik)?.[1];
    const redirect = 'ports.web.http.redirections.entryPoint';
    expect(traefikSet(`${redirect}.to`)).toBe('websecure');
    expect(traefikSet(`${redirect}.scheme`)).toBe('https');
    expect(traefikSet(`${redirect}.permanent`)).toBe('true');
    expect(traefikSet('ports.web.allowACMEByPass')).toBe('true');
    // The ACME http01 solver and the chart's Ingress both select the "traefik" class.
    expect(tofuDefault('./tofu/modules/dns-tls/variables.tf', 'ingress_class')).toBe('traefik');
    expect(read('./tofu/modules/dns-tls/charts/cluster-issuer/values.yaml')).toMatch(
      /^ingressClass: traefik$/m,
    );
    expect(read('../deploy/helm/magnet/values-saas.yaml')).toMatch(/^ {2}className: traefik$/m);
  });

  it('keeps NetworkPolicy enforcement on in every provider (#961)', () => {
    // EKS: the VPC CNI ignores NetworkPolicy unless the addon sets enableNetworkPolicy.
    expect(read('./tofu/providers/aws/main.tf')).toMatch(/enableNetworkPolicy\s*=\s*"true"/);
    // GKE: Calico through the network_policy block and its addon (Dataplane V2 would replace the cluster).
    const gke = /resource "google_container_cluster" "gke" \{[\s\S]*?\n\}\n/.exec(
      read('./tofu/providers/gcp/main.tf'),
    )?.[0];
    expect(gke, 'gcp cluster resource').toBeDefined();
    expect(gke).toMatch(/network_policy \{\s*enabled\s*=\s*true\s*provider\s*=\s*"CALICO"\s*\}/);
    expect(gke).toMatch(/network_policy_config \{\s*disabled\s*=\s*false\s*\}/);
    expect(gke).not.toContain('ADVANCED_DATAPATH');
    // k3s enforces NetworkPolicy by default; a flag or CNI swap that drops that must be a decision.
    const hetzner = read('./tofu/providers/hetzner/main.tf');
    expect(hetzner).not.toContain('--disable-network-policy');
    expect(hetzner).not.toContain('--flannel-backend=none');
  });

  it('uses the Postgres major version of Compose on every cloud provider', () => {
    const major = /^(\d+)/.exec(composeTag('pgvector/pgvector').replace(/^.*-pg/, ''))?.[1] ?? '';
    expect(major).toBe('18');
    expect(tofuDefault('./tofu/modules/postgres/variables.tf', 'pg_image')).toContain(
      `postgresql:${major}.`,
    );
    expect(read('./tofu/providers/aws/main.tf')).toMatch(
      new RegExp(`engine_version\\s*=\\s*"${major}"`),
    );
    expect(read('./tofu/providers/gcp/main.tf')).toContain(
      `database_version    = "POSTGRES_${major}"`,
    );
  });
});
