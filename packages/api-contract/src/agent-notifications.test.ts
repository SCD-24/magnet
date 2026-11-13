import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AgentNotifications,
  SetAgentNotificationsFields,
  SetAgentNotificationsRequest,
  StaleNotificationsBody,
} from './index.js';
import {
  AGENT_NOTIFICATIONS_FIXTURES,
  listAgentNotificationsFixtureFiles,
  loadAgentNotificationsFixture,
  type AgentNotificationsFixtureName,
} from './fixtures.js';

const names = Object.keys(AGENT_NOTIFICATIONS_FIXTURES) as AgentNotificationsFixtureName[];
const README = readFileSync(
  new URL('../fixtures/agent-notifications/README.md', import.meta.url),
  'utf8',
);
const EXPECTED_COUNT = 9;
const TZ_MAX = 64;

const valid = loadAgentNotificationsFixture('put.request.json');
const parses = (body: unknown): boolean => SetAgentNotificationsRequest.safeParse(body).success;
const issuesOf = (r: { error?: { issues: { path: PropertyKey[]; code: string }[] } }) =>
  r.error?.issues.map((i) => [i.path.join('.'), i.code]);

describe('fixture inventory', () => {
  it('maps every fixture on disk', () => {
    const unmapped = listAgentNotificationsFixtureFiles().filter(
      (f) => !(f in AGENT_NOTIFICATIONS_FIXTURES),
    );
    expect(unmapped, `unmapped fixtures: ${unmapped.join(', ')}`).toEqual([]);
  });

  it('has every mapped fixture on disk, exactly 9', () => {
    const onDisk = listAgentNotificationsFixtureFiles();
    expect(names.filter((n) => !onDisk.includes(n))).toEqual([]);
    expect(names).toHaveLength(EXPECTED_COUNT);
    expect(onDisk).toHaveLength(EXPECTED_COUNT);
  });

  it('loader rejects names outside the fixture map before reading', () => {
    expect(() =>
      loadAgentNotificationsFixture('../../package.json' as AgentNotificationsFixtureName),
    ).toThrow(/unknown agent-notifications fixture/);
  });

  it.each(names)('%s parses with its mapped schema', (name) => {
    expect(() => loadAgentNotificationsFixture(name)).not.toThrow();
  });

  it('README mentions every fixture and its status', () => {
    expect(README).toContain(`There are ${String(EXPECTED_COUNT)} JSON fixtures`);
    for (const name of names) {
      const row = README.split('\n').find((line) => line.includes(`\`${name}\``));
      expect(row, `README row for ${name}`).toBeDefined();
      const statusCell = (row ?? '').split('|')[3]?.trim() ?? '';
      const status = AGENT_NOTIFICATIONS_FIXTURES[name].status;
      if (status === null) expect(statusCell).toMatch(/^request body/);
      else expect(statusCell).toBe(String(status));
    }
  });
});

describe('fixture content', () => {
  it('put.200 matches get.200', () => {
    expect(loadAgentNotificationsFixture('put.200.json')).toEqual(
      loadAgentNotificationsFixture('get.200.json'),
    );
  });

  it('put.409 carries the same notifications as get.200', () => {
    expect(loadAgentNotificationsFixture('put.409.json').notifications).toEqual(
      loadAgentNotificationsFixture('get.200.json'),
    );
  });

  it('defaults fixture is version 0 with no quiet hours', () => {
    const body = loadAgentNotificationsFixture('get.200-defaults.json');
    expect(body.version).toBe(0);
    expect(body.quiet_start_min).toBeNull();
    expect(body.quiet_end_min).toBeNull();
  });
});

describe('SetAgentNotificationsRequest', () => {
  it('accepts both quiet bounds null or both set, and expected_version 0', () => {
    expect(parses({ ...valid, quiet_start_min: null, quiet_end_min: null })).toBe(true);
    expect(parses(valid)).toBe(true);
    expect(parses({ ...valid, expected_version: 0 })).toBe(true);
  });

  it('rejects exactly one quiet bound null, on the quiet_start_min path', () => {
    expect(parses({ ...valid, quiet_end_min: null })).toBe(false);
    expect(parses({ ...valid, quiet_start_min: null })).toBe(false);
    const result = SetAgentNotificationsRequest.safeParse({ ...valid, quiet_end_min: null });
    expect(result.success ? [] : result.error.issues.map((i) => i.path.join('.'))).toEqual([
      'quiet_start_min',
    ]);
  });

  it('bounds minutes to 0..1439', () => {
    expect(parses({ ...valid, quiet_start_min: 1440 })).toBe(false);
    expect(parses({ ...valid, quiet_start_min: -1 })).toBe(false);
    expect(parses({ ...valid, quiet_start_min: 0, quiet_end_min: 1439 })).toBe(true);
  });

  it('bounds batch_window_secs to 60..86400', () => {
    expect(parses({ ...valid, batch_window_secs: 59 })).toBe(false);
    expect(parses({ ...valid, batch_window_secs: 86401 })).toBe(false);
    expect(parses({ ...valid, batch_window_secs: 60 })).toBe(true);
    expect(parses({ ...valid, batch_window_secs: 86400 })).toBe(true);
  });

  it('validates timezone', () => {
    expect(parses({ ...valid, timezone: '' })).toBe(false);
    expect(parses({ ...valid, timezone: 'a'.repeat(TZ_MAX + 1) })).toBe(false);
    expect(parses({ ...valid, timezone: 'Mars/Base' })).toBe(false);
    expect(parses({ ...valid, timezone: 'UTC' })).toBe(true);
  });

  it('requires a non-negative integer expected_version', () => {
    expect(parses({ ...valid, expected_version: -1 })).toBe(false);
    const rest: Record<string, unknown> = { ...valid };
    delete rest.expected_version;
    expect(parses(rest)).toBe(false);
  });

  it('rejects unknown keys and non-integer values', () => {
    expect(parses({ ...valid, extra: 1 })).toBe(false);
    expect(parses({ ...valid, batch_window_secs: 90.5 })).toBe(false);
    expect(parses({ ...valid, quiet_start_min: 1.5 })).toBe(false);
    expect(parses({ ...valid, expected_version: 1.5 })).toBe(false);
  });

  it('reports bad integers alongside half-set quiet hours, as zod 3 did', () => {
    const body = {
      ...valid,
      quiet_start_min: 1.5,
      quiet_end_min: null,
      batch_window_secs: 90.5,
      expected_version: 1.5,
    };
    expect(issuesOf(SetAgentNotificationsRequest.safeParse(body))).toEqual([
      ['quiet_start_min', 'invalid_type'],
      ['batch_window_secs', 'invalid_type'],
      ['expected_version', 'invalid_type'],
      ['quiet_start_min', 'custom'],
    ]);
  });

  it('fields stay an extendable ZodObject', () => {
    const extended = SetAgentNotificationsFields.extend({
      note: SetAgentNotificationsFields.shape.timezone,
    });
    expect(extended.shape).toHaveProperty('note');
    expect(Object.keys(SetAgentNotificationsFields.shape)).toHaveLength(5);
  });
});

describe('response schemas', () => {
  it('AgentNotifications rejects a negative version', () => {
    const body = loadAgentNotificationsFixture('get.200.json');
    expect(AgentNotifications.safeParse({ ...body, version: -1 }).success).toBe(false);
  });

  it('StaleNotificationsBody rejects wrong code, extra keys and a missing notifications', () => {
    const body = loadAgentNotificationsFixture('put.409.json');
    expect(StaleNotificationsBody.safeParse(body).success).toBe(true);
    expect(StaleNotificationsBody.safeParse({ ...body, code: 'not_found' }).success).toBe(false);
    expect(StaleNotificationsBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
    expect(
      StaleNotificationsBody.safeParse({ code: body.code, message: body.message }).success,
    ).toBe(false);
  });
});
