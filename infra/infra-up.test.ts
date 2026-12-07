import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  composeUpArgs,
  infraReadiness,
  infraServices,
  oneShotServices,
} from '../scripts/dev-all-services.mjs';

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

  const oneShots = new Set(['computer-cold-tier-init', 'vault-init']);

  it('counts a one-shot nothing depends on as ready once it exited 0 (what Compose --wait rejects)', () => {
    const entries = [
      entry('postgres', 'running', 0, 'healthy'),
      entry('computer-cold-tier-init', 'exited', 0),
    ];
    expect(infraReadiness(['postgres', 'computer-cold-tier-init'], entries, oneShots)).toEqual({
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
    expect(infraReadiness(['vault-init', 'minio', 'postgres'], entries, oneShots).failed).toEqual([
      'vault-init: exited (2)',
      'minio: dead',
      'postgres: unhealthy',
    ]);
  });

  it('waits for a starting healthcheck, a created or restarting container, and a missing one', () => {
    const entries = [
      entry('postgres', 'running', 0, 'starting'),
      entry('keycloak', 'created'),
      entry('spire-agent', 'restarting'),
    ];
    expect(
      infraReadiness(['postgres', 'keycloak', 'spire-agent', 'temporal'], entries, oneShots),
    ).toEqual({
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
    expect(infraReadiness(['keycloak', 'vault'], entries, oneShots)).toEqual({
      failed: [],
      pending: [],
    });
  });

  it('fails a long-running service that exited 0 (Compose --wait rejects it too)', () => {
    const entries = [entry('postgres', 'exited', 0), entry('vault-init', 'exited', 0)];
    expect(infraReadiness(['postgres', 'vault-init'], entries, oneShots)).toEqual({
      failed: ['postgres: exited (0)'],
      pending: [],
    });
  });

  it('treats a one-shot that exited 0 as ready and one not yet started as pending', () => {
    const done = [entry('vault-init', 'exited', 0)];
    expect(infraReadiness(['vault-init'], done, oneShots)).toEqual({ failed: [], pending: [] });
    const created = [entry('vault-init', 'created')];
    expect(infraReadiness(['vault-init'], created, oneShots).pending).toEqual(['vault-init']);
  });
});

describe('oneShotServices (real docker-compose.yml)', () => {
  const compose = parse(readFileSync(resolve(__dirname, '../docker-compose.yml'), 'utf8'));
  const found = oneShotServices(compose);

  it('includes the one-shots that tripped Compose --wait in CI', () => {
    for (const name of [
      'computer-cold-tier-init',
      'vault-init',
      'minio-init',
      'temporal-init',
      'spire-bootstrap',
      'keycloak-realm-security',
    ]) {
      expect(found.has(name), name).toBe(true);
    }
  });

  it('excludes long-running services, whatever their restart policy', () => {
    for (const name of ['postgres', 'temporal', 'keycloak', 'vault', 'minio', 'spire-agent']) {
      expect(found.has(name), name).toBe(false);
    }
  });
});
