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
  temporal: { '1.8.0': '1.32.2' },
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
