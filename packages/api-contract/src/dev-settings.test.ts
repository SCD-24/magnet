import { describe, expect, it } from 'vitest';
import {
  DEV_SETTING_KEYS,
  DEV_SETTINGS,
  PutDevSettingsBody,
  devSettingLoosens,
  devSettingValue,
  onDevSettingKeys,
  registryHost,
  type DevSettingKey,
  type DevSettingValue,
} from './dev-settings.js';

const ON_KEYS = [
  'require_gate',
  'force_with_lease',
  'no_checks',
  'follow_up',
  'follow_up_days',
  'follow_up_minutes',
  'plan_approval',
  'plan_approval_tasks',
  'review_mode',
  'verify_attempts',
  'gate_clauses_off',
  'wave_width',
  'rerun_failed',
  'job_minutes_max',
  'registry_hosts',
];

describe('the catalogue', () => {
  it('lists the 21 keys in order', () => {
    expect(Object.keys(DEV_SETTINGS)).toEqual([...DEV_SETTING_KEYS]);
    expect(DEV_SETTING_KEYS).toHaveLength(21);
  });

  it('is on for exactly the fifteen shipped keys', () => {
    expect(onDevSettingKeys()).toEqual(ON_KEYS);
  });

  it('parses every default with its own schema and gives every spec a label and help', () => {
    for (const key of DEV_SETTING_KEYS) {
      const spec = DEV_SETTINGS[key];
      expect(devSettingValue(key).safeParse(spec.default).success, key).toBe(true);
      expect(spec.label.length, key).toBeGreaterThan(0);
      expect(spec.label.length, key).toBeLessThanOrEqual(60);
      expect(spec.help.length, key).toBeGreaterThan(0);
      expect(spec.help.length, key).toBeLessThanOrEqual(200);
    }
  });

  it('allows the scopes per key', () => {
    const userOnly = ['follow_up', 'follow_up_days', 'follow_up_minutes', 'registry_hosts'];
    for (const key of DEV_SETTING_KEYS) {
      const expected =
        key === 'no_checks' ? ['repo'] : userOnly.includes(key) ? ['user'] : ['user', 'agent'];
      expect(DEV_SETTINGS[key].scopes, key).toEqual(expected);
    }
  });

  it('enforces the job limit in the guard and says so', () => {
    expect(DEV_SETTINGS.job_minutes_max.enforced).toBe('guard');
    expect(DEV_SETTINGS.registry_hosts.enforced).toBe('guard');
    expect(DEV_SETTINGS.job_minutes_max.help).toContain('Policy Guard blocks');
    expect(DEV_SETTINGS.require_gate.help).toContain('step-up sign-in');
    expect(DEV_SETTINGS.registry_hosts.help).toContain('Added hosts get no credentials.');
  });

  it('keeps the unset wave width null and refuses null elsewhere', () => {
    expect(devSettingValue('wave_width').safeParse(null).success).toBe(true);
    expect(devSettingValue('verify_attempts').safeParse(null).success).toBe(false);
    expect(devSettingValue('verify_attempts').safeParse(11).success).toBe(false);
  });
});

describe('devSettingLoosens', () => {
  const cases: [DevSettingKey, DevSettingValue, DevSettingValue][] = [
    ['require_gate', true, false],
    ['plan_approval', 'always', 'risky'],
    ['plan_approval', 'always', 'never'],
    ['plan_approval', 'risky', 'never'],
    ['plan_approval_tasks', 5, 0],
    ['plan_approval_tasks', 5, 9],
    ['review_mode', 'before_ship', 'off'],
    ['review_mode', 'per_wave', 'off'],
    ['gate_clauses_off', [], ['checks']],
    ['gate_clauses_off', ['base'], ['base', 'findings']],
    ['registry_hosts', [], ['registry.example.org']],
  ];

  it.each(cases)('%s %j -> %j loosens', (key, before, after) => {
    expect(devSettingLoosens(key, before, after)).toBe(true);
    expect(devSettingLoosens(key, after, before)).toBe(false);
  });

  it('does not loosen a tightening or an unrelated change', () => {
    expect(devSettingLoosens('plan_approval_tasks', 5, 3)).toBe(false);
    expect(devSettingLoosens('plan_approval_tasks', 0, 5)).toBe(false);
    expect(devSettingLoosens('review_mode', 'off', 'off')).toBe(false);
    expect(devSettingLoosens('verify_attempts', 3, 10)).toBe(false);
    expect(devSettingLoosens('follow_up', true, false)).toBe(false);
  });

  it('judges an unset value as the default', () => {
    expect(devSettingLoosens('plan_approval', undefined, 'never')).toBe(true);
    expect(devSettingLoosens('require_gate', undefined, false)).toBe(false);
  });
});

describe('registryHost', () => {
  it('accepts a lower-case DNS name', () => {
    expect(registryHost.safeParse('registry.example.org').success).toBe(true);
  });

  it.each([
    ['an IP literal', '10.0.0.1'],
    ['one label', 'example'],
    ['an empty label', 'a..b'],
    ['a wildcard', '*.example.org'],
    ['a port', 'example.org:8443'],
    ['upper case', 'Registry.Example.org'],
    ['localhost', 'localhost'],
    [
      '254 characters',
      `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(58)}.org`,
    ],
  ])('refuses %s', (_name, host) => {
    expect(registryHost.safeParse(host).success).toBe(false);
  });

  it('refuses duplicates and more than 20 hosts in the list', () => {
    const schema = devSettingValue('registry_hosts');
    expect(schema.safeParse(['a.example.org', 'a.example.org']).success).toBe(false);
    const many = Array.from({ length: 21 }, (_v, i) => `h${i}.example.org`);
    expect(schema.safeParse(many).success).toBe(false);
  });
});

describe('PutDevSettingsBody', () => {
  it('accepts a set and a clear', () => {
    expect(
      PutDevSettingsBody.safeParse({ set: { follow_up: false }, clear: ['no_checks'] }).success,
    ).toBe(true);
  });

  it('refuses an unknown key, a key in both lists and an empty body', () => {
    expect(PutDevSettingsBody.safeParse({ set: { nope: 1 } }).success).toBe(false);
    expect(PutDevSettingsBody.safeParse({ clear: ['nope'] }).success).toBe(false);
    expect(
      PutDevSettingsBody.safeParse({ set: { follow_up: true }, clear: ['follow_up'] }).success,
    ).toBe(false);
    expect(PutDevSettingsBody.safeParse({}).success).toBe(false);
    expect(PutDevSettingsBody.safeParse({ set: {}, clear: [] }).success).toBe(false);
    expect(PutDevSettingsBody.safeParse({ clear: ['follow_up'], extra: 1 }).success).toBe(false);
  });
});
