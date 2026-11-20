import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { DEV_SETTING_FALLBACK, loadDevSettings, parseDevSettings } from './dev-settings.js';

const entry = (value: unknown) => ({ value, source: 'user' });

describe('parseDevSettings', () => {
  it('reads a full answer', () => {
    const answer = {
      wave_width: entry(4),
      rerun_failed: entry(false),
      check_budget: entry('fail'),
      check_budget_percent: entry(120),
      affected_tests: entry(false),
    };
    expect(parseDevSettings(answer)).toEqual({
      waveWidth: 4,
      rerunFailed: false,
      checkBudget: 'fail',
      checkBudgetPercent: 120,
      affectedTests: false,
    });
  });

  it('gives the defaults for an empty object and for answers that are not objects', () => {
    expect(parseDevSettings({})).toEqual(DEV_SETTING_FALLBACK);
    expect(parseDevSettings(null)).toEqual(DEV_SETTING_FALLBACK);
    expect(parseDevSettings('x')).toEqual(DEV_SETTING_FALLBACK);
    expect(DEV_SETTING_FALLBACK.waveWidth).toBeNull();
  });

  it('gives the default of each value of the wrong type or out of range', () => {
    const answer = {
      wave_width: entry('4'),
      rerun_failed: entry('no'),
      check_budget: entry('loud'),
      check_budget_percent: entry(5),
      affected_tests: 7,
    };
    expect(parseDevSettings(answer)).toEqual(DEV_SETTING_FALLBACK);
    expect(parseDevSettings({ wave_width: entry(17) }).waveWidth).toBeNull();
    expect(parseDevSettings({ wave_width: entry(2.5) }).waveWidth).toBeNull();
    expect(parseDevSettings({ wave_width: entry(null) }).waveWidth).toBeNull();
  });
});

describe('loadDevSettings', () => {
  it('asks dev_settings_for with the agent and the repo key and parses the answer', async () => {
    const query = vi.fn(() => Promise.resolve({ rows: [{ settings: { wave_width: entry(3) } }] }));
    const c = { query } as unknown as pg.PoolClient;
    const got = await loadDevSettings(c, 'agent-1', null);
    expect(got).toEqual({ ...DEV_SETTING_FALLBACK, waveWidth: 3 });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('dev_settings_for'), [
      'agent-1',
      null,
    ]);
  });

  it('rejects when the query fails', async () => {
    const c = { query: () => Promise.reject(new Error('down')) } as unknown as pg.PoolClient;
    await expect(loadDevSettings(c, 'agent-1', null)).rejects.toThrow('down');
  });
});
