import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  checkDependsOn,
  loadServices,
  renderCompose,
  routineGrantModeErrors,
  vmGateModeErrors,
} from '../scripts/gen-deploy.mjs';

describe('vm gate mode', () => {
  it('rejects two services that disagree with each other or with vmGateMode', () => {
    const errors = vmGateModeErrors({
      vmGateMode: { helm: 'enforce', compose: 'shadow' },
      services: [
        { name: 'policy-guard', helmEnv: { EGRESS_VM_GATE_MODE: 'enforce' } },
        {
          name: 'egress-proxy',
          helmEnv: { EGRESS_VM_GATE_MODE: 'off' },
          compose: { env: { EGRESS_VM_GATE_MODE: 'enforce' } },
        },
      ],
    });
    expect(errors.join('\n')).toContain('EGRESS_VM_GATE_MODE helm disagrees');
    expect(errors.join('\n')).toContain(
      'egress-proxy sets EGRESS_VM_GATE_MODE=enforce for compose',
    );
  });

  it('accepts the shared mode when neither service sets its own', () => {
    expect(
      vmGateModeErrors({
        vmGateMode: { helm: 'enforce', compose: 'shadow' },
        services: [{ name: 'policy-guard' }, { name: 'egress-proxy' }],
      }),
    ).toEqual([]);
  });
});

describe('ROUTINE_GRANT_MODE on policy-guard (#860 S1)', () => {
  const root = new URL('../deploy/', import.meta.url);
  const compose = parse(readFileSync(new URL('compose/services.generated.yml', root), 'utf8')) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };
  const helm = parse(readFileSync(new URL('helm/magnet/values.yaml', root), 'utf8')) as {
    services: Record<string, { env?: Record<string, string> }>;
  };

  it('is shadow in Helm and defaults to shadow in Compose, so the 7-day count starts', () => {
    expect(helm.services['policy-guard']?.env?.ROUTINE_GRANT_MODE).toBe('shadow');
    expect(compose.services['policy-guard']?.environment?.ROUTINE_GRANT_MODE).toBe(
      '${ROUTINE_GRANT_MODE:-shadow}',
    );
  });

  it('keeps the code default off and names rollback in the release notes', () => {
    const config = readFileSync(
      new URL('../services/policy-guard/src/config.rs', import.meta.url),
      'utf8',
    );
    expect(config).toContain('Per-routine grant stage (`ROUTINE_GRANT_MODE`); off by default.');
    const notes = readFileSync(new URL('../docs/release-notes.md', import.meta.url), 'utf8');
    expect(notes).toMatch(
      /ROUTINE_GRANT_MODE[^\n]*rollback[^\n]*off|rollback[^\n]*ROUTINE_GRANT_MODE[^\n]*off/i,
    );
  });

  it('fails on a value other than off, shadow or enforce, in any slot', () => {
    const guard = (patch: object) => ({ services: [{ name: 'policy-guard', ...patch }] });
    for (const ok of ['off', 'shadow', 'enforce']) {
      expect(routineGrantModeErrors(guard({ helmEnv: { ROUTINE_GRANT_MODE: ok } }))).toEqual([]);
      expect(
        routineGrantModeErrors(
          guard({ compose: { env: { ROUTINE_GRANT_MODE: `\${ROUTINE_GRANT_MODE:-${ok}}` } } }),
        ),
      ).toEqual([]);
    }
    expect(routineGrantModeErrors(guard({}))).toEqual([]);
    expect(routineGrantModeErrors({ services: [{ name: 'other' }] })).toEqual([]);
    for (const bad of ['Shadow', 'on', 'true', '', 'shadow ', 'enforced']) {
      for (const patch of [
        { env: { ROUTINE_GRANT_MODE: bad } },
        { helmEnv: { ROUTINE_GRANT_MODE: bad } },
        { compose: { env: { ROUTINE_GRANT_MODE: bad } } },
        { compose: { env: { ROUTINE_GRANT_MODE: `\${ROUTINE_GRANT_MODE:-${bad}}` } } },
      ]) {
        const errors = routineGrantModeErrors(guard(patch));
        expect(errors, JSON.stringify(patch)).toHaveLength(1);
        expect(errors[0]).toContain('must be off, shadow or enforce');
      }
    }
  });
});

describe('deploy config drift', () => {
  it('generated Compose and Helm files match deploy/services.yaml', () => {
    const script = fileURLToPath(new URL('../scripts/gen-deploy.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(result.stderr, 'run `pnpm deploy:gen`').toBe('');
    expect(result.status).toBe(0);
  });
});

describe('NATIVE_DEVELOPMENT in the generated deploy files', () => {
  type Svc = {
    name: string;
    env?: Record<string, string>;
    helmEnv?: Record<string, string>;
    compose?: { env?: Record<string, string> };
  };
  const key = 'NATIVE_DEVELOPMENT';
  const services = loadServices() as Svc[];
  const readers = ['platform-api', 'memory-engine', 'agent-runtime', 'agent-worker'];
  const others = ['tool-mcp-registry', 'egress-proxy'];
  const root = new URL('../deploy/', import.meta.url);
  const compose = parse(readFileSync(new URL('compose/services.generated.yml', root), 'utf8')) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };
  const helm = parse(readFileSync(new URL('helm/magnet/values.yaml', root), 'utf8')) as {
    services: Record<string, { env?: Record<string, string> }>;
  };

  it('is on by default for the four services that read it and left out for the proxy and registry', () => {
    const declared = services
      .filter((s) => [s.env, s.helmEnv, s.compose?.env].some((e) => e && key in e))
      .map((s) => s.name);
    expect(declared.sort()).toEqual([...readers].sort());
    for (const name of others) expect(services.map((s) => s.name)).toContain(name);
    for (const name of readers) {
      expect(compose.services[name]?.environment?.[key], `compose ${name}`).toBe(
        '${NATIVE_DEVELOPMENT:-true}',
      );
      expect(helm.services[name]?.env?.[key], `helm ${name}`).toBe('true');
    }
    for (const name of others) {
      expect(compose.services[name]?.environment ?? {}, `compose ${name}`).not.toHaveProperty(key);
      expect(helm.services[name]?.env ?? {}, `helm ${name}`).not.toHaveProperty(key);
    }
  });
});

describe('BRAIN_JOB_INTERVAL_MS in the generated deploy files', () => {
  const key = 'BRAIN_JOB_INTERVAL_MS';
  const root = new URL('../deploy/', import.meta.url);
  const compose = parse(readFileSync(new URL('compose/services.generated.yml', root), 'utf8')) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };
  const helm = parse(readFileSync(new URL('helm/magnet/values.yaml', root), 'utf8')) as {
    services: Record<string, { env?: Record<string, string> }>;
  };

  it('runs hourly by default in Compose and Helm, overridable by env', () => {
    expect(compose.services['memory-engine']?.environment?.[key]).toBe(
      '${BRAIN_JOB_INTERVAL_MS:-3600000}',
    );
    expect(helm.services['memory-engine']?.env?.[key]).toBe('3600000');
  });
});

describe('compose-only long-running dependencies (generator)', () => {
  type Svc = { name: string; compose?: Record<string, unknown> };
  type Out = { services: Record<string, { depends_on?: Record<string, unknown> }> };
  const services = loadServices() as Svc[];
  const worker = services.find((s) => s.name === 'agent-worker') as Svc;
  const dependingOn = (dependsOn: string[]): Svc => ({
    ...worker,
    compose: { ...worker.compose, dependsOn },
  });

  it('accepts spire-server and spire-agent, but no other docker-compose.yml service', () => {
    expect(checkDependsOn([dependingOn(['spire-server', 'spire-agent'])])).toEqual([]);
    expect(checkDependsOn([dependingOn(['spire-bootstrap'])])).toEqual([
      'agent-worker: dependsOn spire-bootstrap is neither infra, a one-shot nor a service',
    ]);
  });

  it('waits for spire-server to be healthy and for spire-agent to start', () => {
    const out = parse(renderCompose([dependingOn(['spire-server', 'spire-agent'])])) as Out;
    expect(out.services['agent-worker']?.depends_on).toMatchObject({
      'spire-server': { condition: 'service_healthy' },
      'spire-agent': { condition: 'service_started' },
    });
  });

  it('emits stop_grace_period only for a service that sets stopGracePeriodSeconds', () => {
    const out = parse(
      renderCompose([
        { ...worker, compose: { ...worker.compose, stopGracePeriodSeconds: 150 } },
        { ...worker, name: 'agent-worker-default' },
      ]),
    ) as { services: Record<string, { stop_grace_period?: string }> };
    expect(out.services['agent-worker']?.stop_grace_period).toBe('150s');
    expect(out.services['agent-worker-default']).not.toHaveProperty('stop_grace_period');
  });

  it('makes agent-worker wait for spire-agent and agent-runtime for spire-server', () => {
    const out = parse(renderCompose(services)) as Out;
    expect(out.services['agent-worker']?.depends_on?.['spire-agent']).toEqual({
      condition: 'service_started',
    });
    expect(out.services['agent-runtime']?.depends_on?.['spire-server']).toEqual({
      condition: 'service_healthy',
    });
  });
});

describe('helm keycloak image', () => {
  it('pins the same Keycloak tag as docker-compose, in the source and generated values', () => {
    const read = (rel: string): string =>
      readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const composeTag = /image:\s*quay\.io\/keycloak\/keycloak:(\S+)/.exec(
      read('../docker-compose.yml'),
    )?.[1];
    expect(composeTag).toBeDefined();
    for (const rel of ['../deploy/helm/values.base.yaml', '../deploy/helm/magnet/values.yaml']) {
      const values = parse(read(rel)) as { keycloak: { image?: { tag?: string } } };
      expect(values.keycloak.image?.tag, rel).toBe(composeTag);
    }
  });
});

describe('git sha stamp on built images (#1391)', () => {
  const SHA_ARG = '${MAGNET_GIT_SHA:-unknown}';
  const read = (rel: string): string =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const manifest = parse(read('../deploy/services.yaml')) as {
    services: { name: string; build?: { dockerfile: string; args?: Record<string, string> } }[];
  };
  const compose = parse(read('../deploy/compose/services.generated.yml')) as {
    services: Record<string, { build?: { dockerfile?: string; args?: Record<string, string> } }>;
  };

  it('passes the sha build arg from MAGNET_GIT_SHA to every service with a build block', () => {
    const built = manifest.services.filter((s) => s.build);
    expect(built.length).toBeGreaterThan(0);
    for (const svc of built) {
      expect(svc.build?.args?.GIT_SHA, svc.name).toBe(SHA_ARG);
    }
  });

  it('passes it to every generated Compose service built from a deploy/docker Dockerfile, migrate included', () => {
    const built = Object.entries(compose.services).filter(([, s]) =>
      s.build?.dockerfile?.startsWith('deploy/docker/'),
    );
    expect(built.map(([name]) => name)).toContain('migrate');
    for (const [name, svc] of built) {
      expect(svc.build?.args?.GIT_SHA, name).toBe(SHA_ARG);
    }
  });

  it('is declared as a build ARG and set as the OCI revision label by every Dockerfile that receives it', () => {
    const dockerfiles = new Set(
      manifest.services.flatMap((s) => (s.build ? [s.build.dockerfile] : [])),
    );
    dockerfiles.add('deploy/docker/migrator.Dockerfile');
    for (const dockerfile of dockerfiles) {
      const text = read(`../${dockerfile}`);
      expect(text, dockerfile).toContain('ARG GIT_SHA=unknown');
      expect(text, dockerfile).toContain('org.opencontainers.image.revision="${GIT_SHA}"');
    }
  });
});
