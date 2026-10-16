import { describe, expect, it } from 'vitest';
import { composeUpArgs, infraServices } from '../scripts/dev-all-services.mjs';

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
  it('builds and waits for exactly the given services', () => {
    expect(composeUpArgs(['postgres', 'vault'])).toEqual([
      'compose',
      'up',
      '-d',
      '--build',
      '--wait',
      'postgres',
      'vault',
    ]);
  });
});
