import { describe, expect, it } from 'vitest';
import { composeUpArgs, infraReadiness, infraServices } from '../scripts/dev-all-services.mjs';

describe('infraServices', () => {
  const app = { services: [{ name: 'api' }, { name: 'web' }] };

  it('drops manifest app services and migrate, keeping order', () => {
    const all = ['postgres', 'api', 'migrate', 'vault', 'web', 'temporal'];
    expect(infraServices(all, app)).toEqual(['postgres', 'vault', 'temporal']);
  });

  it('returns an infra-only list unchanged', () => {
    expect(infraServices(['b', 'a'], app)).toEqual(['b', 'a']);
    expect(infraServices(['b', 'a'], {})).toEqual(['b', 'a']);
  });
});

describe('composeUpArgs', () => {
  it('builds and starts exactly the given services, without Compose --wait', () => {
    expect(composeUpArgs(['postgres', 'vault'])).toEqual([
      'compose',
      'up',
      '-d',
      '--build',
      'postgres',
      'vault',
    ]);
  });
});

describe('infraReadiness', () => {
  const entry = (service: string, state: string, exitCode = 0, health = '') => ({
    service,
    state,
    exitCode,
    health,
  });

  it('counts a one-shot nothing depends on as ready once it exited 0 (what Compose --wait rejects)', () => {
    const entries = [
      entry('postgres', 'running', 0, 'healthy'),
      entry('computer-cold-tier-init', 'exited', 0),
    ];
    expect(infraReadiness(['postgres', 'computer-cold-tier-init'], entries)).toEqual({
      failed: [],
      pending: [],
    });
  });

  it('fails on a non-zero exit, a dead container or an unhealthy one', () => {
    const entries = [
      entry('vault-init', 'exited', 2),
      entry('minio', 'dead'),
      entry('postgres', 'running', 0, 'unhealthy'),
    ];
    expect(infraReadiness(['vault-init', 'minio', 'postgres'], entries).failed).toEqual([
      'vault-init: exited (2)',
      'minio: dead',
      'postgres: unhealthy',
    ]);
  });

  it('waits for a starting healthcheck, a created or restarting container, and a missing one', () => {
    const entries = [
      entry('postgres', 'running', 0, 'starting'),
      entry('keycloak', 'created'),
      entry('spire-agent', 'restarting', 1),
    ];
    expect(infraReadiness(['postgres', 'keycloak', 'spire-agent', 'temporal'], entries)).toEqual({
      failed: [],
      pending: ['postgres', 'keycloak', 'spire-agent', 'temporal'],
    });
  });

  it('accepts running without a healthcheck and running healthy; ignores other services', () => {
    const entries = [
      entry('keycloak', 'running'),
      entry('vault', 'running', 0, 'healthy'),
      entry('api', 'exited', 1),
    ];
    expect(infraReadiness(['keycloak', 'vault'], entries)).toEqual({ failed: [], pending: [] });
  });
});
