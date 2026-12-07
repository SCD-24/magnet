import { describe, expect, it } from 'vitest';
import { infraStatus, missingInfra, parseComposePs } from '../scripts/dev-all-services.mjs';

describe('missingInfra with completed one-shots', () => {
  it('treats a completed one-shot as satisfied', () => {
    expect(missingInfra(['postgres', 'migrate'], ['postgres'], ['migrate'])).toEqual([]);
  });

  it('still reports names that are neither running nor completed', () => {
    expect(missingInfra(['postgres', 'migrate', 'vault'], ['postgres'], ['migrate'])).toEqual([
      'vault',
    ]);
  });

  it('behaves as before when completed is omitted', () => {
    expect(missingInfra(['postgres', 'migrate'], ['postgres'])).toEqual(['migrate']);
  });
});

describe('parseComposePs', () => {
  const migrate = { Service: 'migrate', State: 'exited', ExitCode: 0 };
  const postgres = { Service: 'postgres', State: 'running', ExitCode: 0 };

  it('parses one JSON object per line', () => {
    const text = `${JSON.stringify(postgres)}\n\n${JSON.stringify(migrate)}\n`;
    expect(parseComposePs(text)).toEqual([
      { service: 'postgres', state: 'running', exitCode: 0, health: '' },
      { service: 'migrate', state: 'exited', exitCode: 0, health: '' },
    ]);
  });

  it('parses a JSON array', () => {
    expect(parseComposePs(JSON.stringify([migrate]))).toEqual([
      { service: 'migrate', state: 'exited', exitCode: 0, health: '' },
    ]);
  });

  it('keeps the health status, lower-cased', () => {
    const text = JSON.stringify({ ...postgres, Health: 'Healthy' });
    expect(parseComposePs(text)[0].health).toBe('healthy');
  });

  it('returns [] for blank output', () => {
    expect(parseComposePs('  \n')).toEqual([]);
  });

  it('uses -1 for a missing exit code and drops entries without a service', () => {
    const text = JSON.stringify([{ Service: 'a', State: 'Exited' }, { State: 'running' }]);
    expect(parseComposePs(text)).toEqual([
      { service: 'a', state: 'exited', exitCode: -1, health: '' },
    ]);
  });

  it('throws on invalid JSON', () => {
    expect(() => parseComposePs('{nope')).toThrow(/Could not parse docker compose ps output/);
  });
});

describe('infraStatus', () => {
  const entry = (service: string, state: string, exitCode: number) => ({
    service,
    state,
    exitCode,
  });
  const expected = ['postgres', 'migrate'];
  const check = (migrateExit: number) => {
    const { running, completed } = infraStatus([
      entry('postgres', 'running', 0),
      entry('migrate', 'exited', migrateExit),
    ]);
    return missingInfra(expected, running, completed);
  };

  it('splits running from exited-0 and ignores non-zero exits', () => {
    expect(infraStatus([entry('a', 'running', 0), entry('b', 'exited', 0)])).toEqual({
      running: ['a'],
      completed: ['b'],
    });
    expect(infraStatus([entry('c', 'exited', 1)])).toEqual({ running: [], completed: [] });
  });

  it('dedupes names', () => {
    const dupes = [entry('a', 'running', 0), entry('a', 'running', 0)];
    expect(infraStatus(dupes).running).toEqual(['a']);
  });

  it('accepts migrate when it exited 0', () => {
    expect(check(0)).toEqual([]);
  });

  it('rejects migrate when it exited non-zero', () => {
    expect(check(1)).toEqual(['migrate']);
  });

  it('treats the vault-init one-shot as satisfied once it exited 0, not before', () => {
    const wanted = ['vault', 'vault-init'];
    const status = (initState: string, initExit: number) => {
      const { running, completed } = infraStatus([
        entry('vault', 'running', 0),
        entry('vault-init', initState, initExit),
      ]);
      return missingInfra(wanted, running, completed);
    };
    expect(status('exited', 0)).toEqual([]);
    expect(status('exited', 1)).toEqual(['vault-init']);
    expect(status('running', 0)).toEqual([]);
  });
});
