import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checkDependsOn, loadServices, renderCompose } from '../scripts/gen-deploy.mjs';

describe('deploy config drift', () => {
  it('generated Compose and Helm files match deploy/services.yaml', () => {
    const script = fileURLToPath(new URL('../scripts/gen-deploy.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(result.stderr, 'run `pnpm deploy:gen`').toBe('');
    expect(result.status).toBe(0);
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
