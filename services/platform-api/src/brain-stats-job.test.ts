import type { StatsResponse } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { toStatsJson } from './brain-map.js';

const json = (s: object) => toStatsJson(s as unknown as StatsResponse);

describe('brain stats job fields', () => {
  it('maps the job fields when present as true or false and omits them when absent', () => {
    expect(json({ jobEnabled: true, jobIntervalMs: 60_000n })).toMatchObject({
      job_enabled: true,
      job_interval_ms: 60_000,
    });
    expect(json({ jobEnabled: false, jobIntervalMs: 0n })).toMatchObject({
      job_enabled: false,
      job_interval_ms: 0,
    });
    const absent = json({});
    expect(absent).not.toHaveProperty('job_enabled');
    expect(absent).not.toHaveProperty('job_interval_ms');
  });
});
