import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #946 slice 2: the in-cluster Temporal runs the Magnet server image (SPIFFE claim mapper + allow-list) in
 * enforce mode on the public frontend, and the internal frontend carries Temporal's own traffic.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';

const SELFHOST = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
];
const SAAS = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
];
const KIND = ['-f', join(chart, 'ci/kind-values.yaml')];
const HTTPS_ISSUER = ['--set', 'keycloak.externalUrl=https://sso.example.com/auth'];
const REPOSITORY = 'ghcr.io/scd-24/magnet-temporal-server';
const MODE = 'MAGNET_TEMPORAL_AUTHZ_MODE';

function helm(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

interface Container {
  image?: string;
  env?: { name: string; value?: string }[];
}
interface Doc {
  kind?: string;
  metadata?: { name?: string };
  spec?: { template?: { spec?: { containers?: Container[] } } };
}

function render(...args: string[]): Doc[] {
  const res = helm(...args);
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null);
}

const container = (docs: Doc[], name: string): Container | undefined =>
  docs.find((d) => d.kind === 'Deployment' && d.metadata?.name === name)?.spec?.template?.spec
    ?.containers?.[0];
const envOf = (c: Container | undefined, name: string): string | undefined =>
  c?.env?.find((e) => e.name === name)?.value;

describe('Temporal authorizer values (#946)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    temporalAuthz: { allowAudit: boolean };
  };

  it('never allows audit mode by default', () => {
    expect(values.temporalAuthz.allowAudit).toBe(false);
  });

  it.each(['values-saas.yaml', 'values-selfhost.yaml', 'ci/kind-values.yaml'])(
    '%s runs the Magnet server image, internal-frontend and enforce mode explicitly',
    (rel) => {
      const overlay = parse(read(`deploy/helm/magnet/${rel}`)) as {
        temporalAuthz?: unknown;
        temporal: {
          server: {
            image: { repository: string };
            'internal-frontend': { enabled: boolean };
            frontend: { additionalEnv: { name: string; value: string }[] };
          };
        };
      };
      expect(overlay.temporalAuthz, rel).toBeUndefined();
      expect(overlay.temporal.server.image.repository).toBe(REPOSITORY);
      expect(overlay.temporal.server['internal-frontend'].enabled).toBe(true);
      expect(overlay.temporal.server.frontend.additionalEnv).toEqual([
        { name: MODE, value: 'enforce' },
      ]);
    },
  );

  it('builds the image from deploy/docker with a Go module only context, bases pinned by digest', () => {
    const dockerfile = read('deploy/docker/temporal-server.Dockerfile');
    expect(dockerfile).toMatch(/^FROM golang:\S+@sha256:[0-9a-f]{64} AS build$/m);
    expect(dockerfile).toMatch(/^FROM temporalio\/server:\S+@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile).toContain('COPY infra/temporal-server/');
    expect(read('deploy/docker/temporal-server.Dockerfile.dockerignore')).toMatch(
      /^!infra\/temporal-server\/$/m,
    );
    // The Dockerfile's Temporal version follows go.mod and the subchart's server image tag.
    const gomod = read('infra/temporal-server/go.mod');
    const version = /go\.temporal\.io\/server (v[\d.]+)/.exec(gomod)?.[1];
    expect(dockerfile).toContain(`ARG TEMPORAL_VERSION=${version?.slice(1)}`);
  });

  it('is built by the deploy matrix and the kind bake, and pinned through images-values.yaml', () => {
    const images = JSON.parse(
      spawnSync(process.execPath, ['deploy/ci/list-images.mjs'], { cwd: root, encoding: 'utf8' })
        .stdout,
    ) as { name: string; repository: string; dockerfile: string }[];
    const image = images.find((i) => i.name === 'temporal-server');
    expect(image?.repository).toBe(REPOSITORY);
    expect(image?.dockerfile).toBe('deploy/docker/temporal-server.Dockerfile');
    const bake = JSON.parse(
      spawnSync(process.execPath, ['deploy/ci/list-images.mjs', '--bake'], {
        cwd: root,
        encoding: 'utf8',
      }).stdout,
    ) as { group: { default: { targets: string[] } }; target: Record<string, { tags: string[] }> };
    expect(bake.group.default.targets).toContain('temporal-server');
    expect(bake.target['temporal-server']?.tags).toEqual([`${REPOSITORY}:ci`]);
    const deploy = read('.github/workflows/deploy.yml');
    expect(deploy).toContain('[ "$name" != temporal-server ] || continue');
    expect(deploy).toMatch(
      /tag: \$\{GITHUB_SHA\}@\$\(cat digests\/digest-temporal-server\/digest\.txt\)/,
    );
  });

  it.runIf(helmRequired)('has helm and the chart dependencies in CI', () => {
    expect(helmAvailable, 'run deploy/ci/helm-deps.sh after setup-helm').toBe(true);
  });

  describe.skipIf(!helmAvailable)('helm template (needs helm and `deploy/ci/helm-deps.sh`)', () => {
    it.each([
      ['selfhost', [...SELFHOST, ...HTTPS_ISSUER], /:ci$/],
      ['saas', [...SAAS, ...HTTPS_ISSUER], /:ci$/],
      ['kind', KIND, /:ci$/],
    ])('%s: every Temporal server Deployment runs the Magnet image', (_name, args, tag) => {
      const docs = render(...(args as string[]));
      for (const svc of ['frontend', 'internal-frontend', 'history', 'matching', 'worker']) {
        const image = container(docs, `temporal-${svc}`)?.image ?? '';
        expect(image, svc).toContain(REPOSITORY);
        expect(image, svc).toMatch(tag as RegExp);
      }
      // The mode is only on the public frontend; internal-frontend uses Temporal's own claim mapper.
      expect(envOf(container(docs, 'temporal-frontend'), MODE)).toBe('enforce');
      expect(envOf(container(docs, 'temporal-internal-frontend'), MODE)).toBeUndefined();
      expect(envOf(container(docs, 'temporal-history'), MODE)).toBeUndefined();
      expect(envOf(container(docs, 'temporal-frontend'), 'USE_INTERNAL_FRONTEND')).toBe('1');
    });

    it('selfhost: admin tools and the namespace job reach the internal frontend, not the public one', () => {
      const docs = render(...SELFHOST, ...HTTPS_ISSUER);
      const tools = container(docs, 'temporal-admintools');
      expect(envOf(tools, 'TEMPORAL_ADDRESS')).toBe('temporal-internal-frontend:7236');
      expect(envOf(tools, 'TEMPORAL_TLS_SERVER_NAME')).toBe('temporal-internode');
    });

    it('the images-values.yaml block of deploy.yml pins the tag with the digest', () => {
      const digest = `sha256:${'a'.repeat(64)}`;
      const docs = render(
        ...SELFHOST,
        ...HTTPS_ISSUER,
        '--set',
        `temporal.server.image.tag=abc123@${digest}`,
      );
      expect(container(docs, 'temporal-frontend')?.image).toBe(`${REPOSITORY}:abc123@${digest}`);
    });

    describe('the render refuses an unsafe authorizer setup', () => {
      it.each([
        ['values-selfhost.yaml', []],
        ['values-saas.yaml', ['--set', 'global.requireDigest=false']],
      ])(
        'refuses %s as shipped: its tag is the unpublished placeholder (#1025)',
        (overlay, extra) => {
          const res = helm('-f', join(chart, overlay), ...HTTPS_ISSUER, ...extra);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toMatch(/placeholder 0\.0\.0-dev on frontend/);
        },
      );

      it.each([
        [
          'the stock server image',
          ['--set', 'temporal.server.image.repository=temporalio/server'],
          /Magnet Temporal server image/,
        ],
        [
          'the stock image on the frontend only (per-component override wins over server.image)',
          ['--set', 'temporal.server.frontend.image.repository=temporalio/server'],
          /every Temporal service[^]*got "temporalio\/server" for frontend/,
        ],
        [
          'the stock image on the history service only',
          ['--set', 'temporal.server.history.image.repository=temporalio/server'],
          /got "temporalio\/server" for history/,
        ],
        [
          'a Magnet image repository without a registry (the subchart ignores global.imageRegistry)',
          ['--set', 'temporal.server.image.repository=magnet-temporal-server'],
          /registry-qualified[^]*got "magnet-temporal-server" for frontend/,
        ],
        [
          'an owner/name repository whose registry host was dropped (a Docker Hub name)',
          ['--set', 'temporal.server.image.repository=scd-24/magnet-temporal-server'],
          /registry-qualified[^]*got "scd-24\/magnet-temporal-server" for frontend/,
        ],
        [
          'an empty tag (the subchart ignores global.imageTag)',
          ['--set', 'temporal.server.image.tag='],
          /needs temporal\.server\.image\.tag[^]*invalid image reference/,
        ],
        [
          'the placeholder tag 0.0.0-dev, which no workflow publishes (#1025)',
          ['--set', 'temporal.server.image.tag=0.0.0-dev'],
          /placeholder 0\.0\.0-dev on frontend[^]*Set the tag of the Magnet Temporal server image you pushed/,
        ],
        [
          'the placeholder tag with a digest (the digest does not make the tag real)',
          ['--set', `temporal.server.image.tag=0.0.0-dev@sha256:`],
          /placeholder 0\.0\.0-dev on frontend/,
        ],
        [
          'the placeholder tag on the history service only (per-component override wins)',
          ['--set', 'temporal.server.history.image.tag=0.0.0-dev'],
          /placeholder 0\.0\.0-dev on history/,
        ],
        [
          'internal-frontend off',
          ['--set', 'temporal.server.internal-frontend.enabled=false'],
          /internal-frontend\.enabled=true/,
        ],
        [
          'no explicit mode',
          ['--set', 'temporal.server.frontend.additionalEnv=null'],
          /MAGNET_TEMPORAL_AUTHZ_MODE explicitly/,
        ],
        [
          'a mode that is not enforce',
          [
            '--set',
            `temporal.server.frontend.additionalEnv[0].name=${MODE}`,
            '--set',
            'temporal.server.frontend.additionalEnv[0].value=audit',
          ],
          /only enforce is accepted/,
        ],
        [
          'a mode typo',
          [
            '--set',
            `temporal.server.frontend.additionalEnv[0].name=${MODE}`,
            '--set',
            'temporal.server.frontend.additionalEnv[0].value=enforced',
          ],
          /only enforce is accepted/,
        ],
        [
          'allowAudit without audit mode',
          [
            '--set',
            `temporal.server.frontend.additionalEnv[0].name=${MODE}`,
            '--set',
            'temporal.server.frontend.additionalEnv[0].value=off',
            '--set',
            'temporalAuthz.allowAudit=true',
          ],
          /only enforce is accepted/,
        ],
      ])('refuses %s', (_why, set, message) => {
        const res = helm(...SELFHOST, ...HTTPS_ISSUER, ...set);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(message);
      });

      it('audit mode renders only with temporalAuthz.allowAudit=true (one rollout release)', () => {
        const docs = render(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set',
          `temporal.server.frontend.additionalEnv[0].name=${MODE}`,
          '--set',
          'temporal.server.frontend.additionalEnv[0].value=audit',
          '--set',
          'temporalAuthz.allowAudit=true',
        );
        expect(envOf(container(docs, 'temporal-frontend'), MODE)).toBe('audit');
      });

      it('rejects unknown temporalAuthz keys (schema)', () => {
        expect(helm(...KIND, '--set', 'temporalAuthz.enable=true').status).not.toBe(0);
      });

      it('plaintext opt-out (temporalTls off) does not need the Magnet image', () => {
        const res = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set',
          'temporalTls.enabled=false',
          '--set',
          'temporalTls.allowPlaintext=true',
          '--set',
          'temporal.server.tls.frontend.enabled=false',
          '--set',
          'temporal.server.tls.internode.enabled=false',
          '--set',
          'temporal.server.image.repository=temporalio/server',
        );
        expect(res.status, res.stderr).toBe(0);
      });
    });
  });
});
