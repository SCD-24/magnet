import {
  DEFAULT_AGENT_MESSAGE_LIMITS,
  DEFAULT_WORK_ITEM_WAKE_LIMITS,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import {
  agentMessageLimits,
  configSchema,
  nativeDevelopment,
  partialRuntimeTls,
  subAgentLimits,
  workItemWakeLimits,
  workItemWakesEnabled,
  workItemWakesWarning,
} from './config.js';
import { workItemPurgeSettings, workItemPurgeWarning } from './work-item-purge-config.js';

/** A valid TEMPORAL_PAYLOAD_KEY: 32 zero bytes, a test key only. */
const PAYLOAD_KEY = 'k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const TLS = {
  TOOL_REGISTRY_URL: 'https://tools',
  RUNTIME_TLS_CERT: 'c',
  RUNTIME_TLS_KEY: 'k',
  RUNTIME_TLS_CA: 'a',
};

describe('configSchema', () => {
  it('accepts no tool-registry settings', () => {
    expect(configSchema.parse({}).TOOL_REGISTRY_URL).toBeUndefined();
  });

  it('treats computers as unavailable unless COMPUTER_VMS_AVAILABLE is true or 1', () => {
    expect(configSchema.parse({}).COMPUTER_VMS_AVAILABLE).toBe(false);
    expect(configSchema.parse({ COMPUTER_VMS_AVAILABLE: '' }).COMPUTER_VMS_AVAILABLE).toBe(false);
    expect(configSchema.parse({ COMPUTER_VMS_AVAILABLE: 'false' }).COMPUTER_VMS_AVAILABLE).toBe(
      false,
    );
    expect(configSchema.parse({ COMPUTER_VMS_AVAILABLE: 'true' }).COMPUTER_VMS_AVAILABLE).toBe(
      true,
    );
    expect(configSchema.parse({ COMPUTER_VMS_AVAILABLE: '1' }).COMPUTER_VMS_AVAILABLE).toBe(true);
  });

  it('turns native development on only for NATIVE_DEVELOPMENT true or 1', () => {
    expect(nativeDevelopment(configSchema.parse({}))).toBe(false);
    for (const on of ['true', '1']) {
      expect(nativeDevelopment(configSchema.parse({ NATIVE_DEVELOPMENT: on }))).toBe(true);
    }
    for (const off of ['false', '', 'yes']) {
      expect(nativeDevelopment(configSchema.parse({ NATIVE_DEVELOPMENT: off }))).toBe(false);
    }
  });

  it('accepts the full URL + TLS set', () => {
    expect(configSchema.parse(TLS).RUNTIME_TLS_CA).toBe('a');
  });

  it('rejects TOOL_REGISTRY_URL without the TLS trio, and a half-set TLS trio', () => {
    expect(configSchema.safeParse({ RUNTIME_TLS_CERT: 'c' }).success).toBe(false);
    expect(configSchema.safeParse({ TOOL_REGISTRY_URL: 'https://t' }).success).toBe(false);
    // Full TLS trio without TOOL_REGISTRY_URL is valid (messaging / delivery only).
    expect(
      configSchema.safeParse({
        RUNTIME_TLS_CERT: 'c',
        RUNTIME_TLS_KEY: 'k',
        RUNTIME_TLS_CA: 'a',
      }).success,
    ).toBe(true);
  });

  it('refuses a partly set RUNTIME_TLS_* trio outside production too, naming the unset keys', () => {
    for (const NODE_ENV of [undefined, 'development', 'test']) {
      const res = configSchema.safeParse({ NODE_ENV, RUNTIME_TLS_CERT: 'c', RUNTIME_TLS_KEY: 'k' });
      expect(res.success).toBe(false);
      const issues = res.success ? [] : res.error.issues;
      expect(issues).toContainEqual(
        expect.objectContaining({
          path: ['RUNTIME_TLS_CA'],
          message: expect.stringContaining('must be set together') as unknown,
        }),
      );
    }
  });

  it('reports which RUNTIME_TLS_* keys are missing only for a partial trio', () => {
    expect(partialRuntimeTls({})).toEqual([]);
    expect(partialRuntimeTls(TLS)).toEqual([]);
    expect(partialRuntimeTls({ RUNTIME_TLS_KEY: 'k' })).toEqual([
      'RUNTIME_TLS_CERT',
      'RUNTIME_TLS_CA',
    ]);
  });

  it('requires the tool-registry settings in production', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'd',
      REGISTRY_URL: 'https://r',
      MEMORY_ENGINE_URL: 'https://m',
    });
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(res.success).toBe(false);
    expect(paths).toEqual(expect.arrayContaining(Object.keys(TLS)));
  });

  it('leaves GUARD_URL unset by default and requires the TLS trio when it is set', () => {
    expect(configSchema.parse({}).GUARD_URL).toBeUndefined();
    expect(configSchema.safeParse({ GUARD_URL: 'https://guard:50051' }).success).toBe(false);
    const full = { ...TLS, GUARD_URL: 'https://guard:50051' };
    expect(configSchema.parse(full).GUARD_URL).toBe('https://guard:50051');
  });

  it('allows GUARD_URL with the TLS trio when TOOL_REGISTRY_URL is unset (compose messaging, #309)', () => {
    const messagingOnly = {
      GUARD_URL: 'https://policy-guard:4201',
      RUNTIME_TLS_CERT: 'c',
      RUNTIME_TLS_KEY: 'k',
      RUNTIME_TLS_CA: 'a',
    };
    const parsed = configSchema.parse(messagingOnly);
    expect(parsed.GUARD_URL).toBe('https://policy-guard:4201');
    expect(parsed.TOOL_REGISTRY_URL).toBeUndefined();
    expect(
      configSchema.safeParse({ TOOL_REGISTRY_URL: 'https://t', ...messagingOnly }).success,
    ).toBe(true);
  });

  it('defaults the agent message limits', () => {
    expect(agentMessageLimits(configSchema.parse({}))).toEqual(DEFAULT_AGENT_MESSAGE_LIMITS);
  });

  it('overrides the agent message limits from the environment', () => {
    const config = configSchema.parse({
      AGENT_MESSAGE_MAX_HOPS: '2',
      AGENT_MESSAGE_MAX_WAKES_PER_CORRELATION: '3',
      AGENT_MESSAGE_MAX_FANOUT_PER_TASK: '4',
      AGENT_MESSAGE_MAX_PER_USER_PER_HOUR: '5',
    });
    expect(agentMessageLimits(config)).toEqual({
      maxHops: 2,
      maxWakesPerCorrelation: 3,
      maxFanOutPerTask: 4,
      maxPerUserPerHour: 5,
    });
    expect(configSchema.safeParse({ AGENT_MESSAGE_MAX_FANOUT_PER_TASK: '0' }).success).toBe(false);
  });

  it('defaults the work-item wake caps to 0 (no cap) and the window to 24 hours', () => {
    expect(DEFAULT_WORK_ITEM_WAKE_LIMITS).toEqual({
      maxWakesPerItem: 0,
      maxWakesPerRecipient: 0,
      wakeWindowHours: 24,
    });
    expect(workItemWakeLimits(configSchema.parse({}))).toEqual(DEFAULT_WORK_ITEM_WAKE_LIMITS);
  });

  it('overrides the work-item wake limits from the environment, accepts 0 for a cap and refuses 0 for the window', () => {
    const config = configSchema.parse({
      WORK_ITEM_MAX_WAKES_PER_ITEM: '3',
      WORK_ITEM_MAX_WAKES_PER_RECIPIENT: '2',
      WORK_ITEM_WAKE_WINDOW_HOURS: '1',
    });
    expect(workItemWakeLimits(config)).toEqual({
      maxWakesPerItem: 3,
      maxWakesPerRecipient: 2,
      wakeWindowHours: 1,
    });
    const noCaps = configSchema.parse({
      WORK_ITEM_MAX_WAKES_PER_ITEM: '0',
      WORK_ITEM_MAX_WAKES_PER_RECIPIENT: '0',
    });
    expect(workItemWakeLimits(noCaps)).toMatchObject({
      maxWakesPerItem: 0,
      maxWakesPerRecipient: 0,
    });
    for (const key of [
      'WORK_ITEM_MAX_WAKES_PER_ITEM',
      'WORK_ITEM_MAX_WAKES_PER_RECIPIENT',
      'WORK_ITEM_WAKE_WINDOW_HOURS',
    ]) {
      expect(configSchema.safeParse({ [key]: '-1' }).success, key).toBe(false);
    }
    expect(configSchema.safeParse({ WORK_ITEM_WAKE_WINDOW_HOURS: '0' }).success).toBe(false);
  });

  it('turns work-item wakes off only for WORK_ITEM_WAKES_ENABLED false or 0', () => {
    expect(workItemWakesEnabled(configSchema.parse({}))).toBe(true);
    for (const on of ['true', '1', ' TRUE ', '', '  ']) {
      const parsed = configSchema.parse({ WORK_ITEM_WAKES_ENABLED: on });
      expect(workItemWakesEnabled(parsed), on).toBe(true);
      expect(workItemWakesWarning(parsed), on).toBeUndefined();
    }
    for (const off of ['false', '0', ' False ', 'FALSE', ' 0 ']) {
      const parsed = configSchema.parse({ WORK_ITEM_WAKES_ENABLED: off });
      expect(workItemWakesEnabled(parsed), off).toBe(false);
      expect(workItemWakesWarning(parsed), off).toBeUndefined();
    }
  });

  it('treats any other WORK_ITEM_WAKES_ENABLED value as off and warns', () => {
    for (const odd of ['yes', 'no', 'off', 'tru', '2']) {
      const parsed = configSchema.parse({ WORK_ITEM_WAKES_ENABLED: odd });
      expect(workItemWakesEnabled(parsed), odd).toBe(false);
      expect(workItemWakesWarning(parsed), odd).toContain('WORK_ITEM_WAKES_ENABLED');
    }
  });

  it('defaults the done work-item purge to on, hourly, 30 days', () => {
    const parsed = configSchema.parse({});
    expect(workItemPurgeSettings(parsed)).toEqual({
      enabled: true,
      intervalMinutes: 60,
      retentionDays: 30,
    });
    expect(workItemPurgeWarning(parsed)).toBeUndefined();
  });

  it('switches the purge off for false or 0, and for an odd value with a warning', () => {
    for (const off of ['false', '0', ' False ']) {
      const parsed = configSchema.parse({ WORK_ITEM_PURGE_ENABLED: off });
      expect(workItemPurgeSettings(parsed).enabled, off).toBe(false);
      expect(workItemPurgeWarning(parsed), off).toBeUndefined();
    }
    const odd = configSchema.parse({ WORK_ITEM_PURGE_ENABLED: 'nope' });
    expect(workItemPurgeSettings(odd).enabled).toBe(false);
    expect(workItemPurgeWarning(odd)).toContain('WORK_ITEM_PURGE_ENABLED');
  });

  it('reads the purge interval and retention, and refuses values the database would not honour', () => {
    const parsed = configSchema.parse({
      WORK_ITEM_PURGE_INTERVAL_MINUTES: '15',
      WORK_ITEM_PURGE_RETENTION_DAYS: '90',
    });
    expect(workItemPurgeSettings(parsed)).toMatchObject({ intervalMinutes: 15, retentionDays: 90 });
    expect(configSchema.safeParse({ WORK_ITEM_PURGE_INTERVAL_MINUTES: '0' }).success).toBe(false);
    expect(configSchema.safeParse({ WORK_ITEM_PURGE_RETENTION_DAYS: '29' }).success).toBe(false);
  });

  it('rejects AGENT_MESSAGE_MAX_HOPS of 0 or an empty string with a clear error', () => {
    for (const value of ['0', '']) {
      const res = configSchema.safeParse({ AGENT_MESSAGE_MAX_HOPS: value });
      expect(res.success).toBe(false);
      const issue = res.success ? undefined : res.error.issues[0];
      expect(issue?.path).toEqual(['AGENT_MESSAGE_MAX_HOPS']);
      expect(issue?.message).toContain('AGENT_MESSAGE_MAX_HOPS');
    }
    expect(configSchema.parse({ AGENT_MESSAGE_MAX_HOPS: '1' }).AGENT_MESSAGE_MAX_HOPS).toBe(1);
  });

  it('defaults the room wake cap to 3 and reads it from the environment', () => {
    expect(configSchema.parse({}).ROOM_MAX_WAKES_PER_MESSAGE).toBe(3);
    expect(configSchema.parse({ ROOM_MAX_WAKES_PER_MESSAGE: '5' }).ROOM_MAX_WAKES_PER_MESSAGE).toBe(
      5,
    );
    expect(configSchema.safeParse({ ROOM_MAX_WAKES_PER_MESSAGE: '0' }).success).toBe(false);
  });

  it('defaults the wake retry cap to 20 attempts, reads it from the environment, rejects 0', () => {
    expect(configSchema.parse({}).WAKE_RETRY_MAX_ATTEMPTS).toBe(20);
    expect(configSchema.parse({ WAKE_RETRY_MAX_ATTEMPTS: '5' }).WAKE_RETRY_MAX_ATTEMPTS).toBe(5);
    expect(configSchema.safeParse({ WAKE_RETRY_MAX_ATTEMPTS: '0' }).success).toBe(false);
  });

  it('defaults the sub-agent limits, reads them from the environment, rejects bad values', () => {
    const d = configSchema.parse({});
    expect([d.SUB_AGENT_MAX_CONCURRENT, d.SUB_AGENT_MAX_DEPTH]).toEqual([20, 2]);
    const c = configSchema.parse({ SUB_AGENT_MAX_CONCURRENT: '5', SUB_AGENT_MAX_DEPTH: '3' });
    expect([c.SUB_AGENT_MAX_CONCURRENT, c.SUB_AGENT_MAX_DEPTH]).toEqual([5, 3]);
    for (const bad of ['0', '', 'x', '1.5', '100000']) {
      expect(configSchema.safeParse({ SUB_AGENT_MAX_CONCURRENT: bad }).success).toBe(false);
    }
    for (const bad of ['0', '', 'x', '11']) {
      expect(configSchema.safeParse({ SUB_AGENT_MAX_DEPTH: bad }).success).toBe(false);
    }
  });

  it('defaults the sub-agent total to 50, reads it from the environment, rejects bad values', () => {
    expect(configSchema.parse({}).SUB_AGENT_MAX_TOTAL).toBe(50);
    expect(configSchema.parse({ SUB_AGENT_MAX_TOTAL: '7' }).SUB_AGENT_MAX_TOTAL).toBe(7);
    expect(configSchema.parse({ SUB_AGENT_MAX_TOTAL: '10000' }).SUB_AGENT_MAX_TOTAL).toBe(10000);
    for (const bad of ['0', '', 'x', '1.5', '-1', '10001']) {
      expect(configSchema.safeParse({ SUB_AGENT_MAX_TOTAL: bad }).success).toBe(false);
    }
  });

  it('defaults the wave width to 2, reads it from the environment, rejects bad values', () => {
    expect(configSchema.parse({}).SUB_AGENT_WAVE_WIDTH).toBe(2);
    expect(configSchema.parse({ SUB_AGENT_WAVE_WIDTH: '1' }).SUB_AGENT_WAVE_WIDTH).toBe(1);
    expect(configSchema.parse({ SUB_AGENT_WAVE_WIDTH: '16' }).SUB_AGENT_WAVE_WIDTH).toBe(16);
    for (const bad of ['0', '', 'x', '1.5', '-1', '17']) {
      expect(configSchema.safeParse({ SUB_AGENT_WAVE_WIDTH: bad }).success).toBe(false);
    }
  });

  it('defaults the plan-run budget to 120 minutes, reads 5 to 150, rejects bad values', () => {
    expect(configSchema.parse({}).PLAN_RUN_MAX_MINUTES).toBe(120);
    expect(configSchema.parse({ PLAN_RUN_MAX_MINUTES: '5' }).PLAN_RUN_MAX_MINUTES).toBe(5);
    expect(configSchema.parse({ PLAN_RUN_MAX_MINUTES: '150' }).PLAN_RUN_MAX_MINUTES).toBe(150);
    for (const bad of ['4', '151', '', 'x', '7.5', '-1']) {
      expect(configSchema.safeParse({ PLAN_RUN_MAX_MINUTES: bad }).success).toBe(false);
    }
  });

  it('hands the activities the sub-agent limits the Guard also defaults to', () => {
    const defaults = { maxConcurrent: 20, maxDepth: 2, maxTotal: 50, waveWidth: 2 };
    expect(subAgentLimits(configSchema.parse({}))).toEqual(defaults);
    const env = {
      SUB_AGENT_MAX_CONCURRENT: '5',
      SUB_AGENT_MAX_DEPTH: '3',
      SUB_AGENT_MAX_TOTAL: '7',
    };
    const set = configSchema.parse(env);
    expect(subAgentLimits(set)).toEqual({
      ...{ maxConcurrent: 5, maxDepth: 3, maxTotal: 7, waveWidth: 2 },
    });
  });

  it('accepts production with everything set', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'd',
      REGISTRY_URL: 'https://r',
      MEMORY_ENGINE_URL: 'https://m',
      TEMPORAL_PAYLOAD_KEY: PAYLOAD_KEY,
      ...TLS,
    });
    expect(res.success).toBe(true);
  });
});

describe('Temporal client mTLS config (#906)', () => {
  it('accepts all three TEMPORAL_TLS_* files or none, refuses a partial set', () => {
    const all = { TEMPORAL_TLS_CERT: 'c', TEMPORAL_TLS_KEY: 'k', TEMPORAL_TLS_CA: 'a' };
    expect(configSchema.safeParse({}).success).toBe(true);
    expect(configSchema.safeParse(all).success).toBe(true);
    expect(configSchema.safeParse({ TEMPORAL_TLS_CERT: 'c', TEMPORAL_TLS_KEY: 'k' }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ TEMPORAL_TLS_SERVER_NAME: 'x' }).success).toBe(false);
  });
});

describe('Temporal payload key config (#906)', () => {
  const prod = {
    NODE_ENV: 'production',
    DATABASE_URL: 'd',
    REGISTRY_URL: 'https://r',
    MEMORY_ENGINE_URL: 'https://m',
    TOOL_REGISTRY_URL: 'https://t',
    MODEL_GATEWAY_URL: 'https://g',
    RUNTIME_TLS_CERT: 'c',
    RUNTIME_TLS_KEY: 'k',
    RUNTIME_TLS_CA: 'a',
  };
  const issuePaths = (env: object): unknown[] => {
    const res = configSchema.safeParse(env);
    return res.success ? [] : res.error.issues.map((i) => i.path[0]);
  };

  it('is optional outside production, and an empty value counts as unset', () => {
    expect(configSchema.safeParse({}).success).toBe(true);
    expect(configSchema.parse({ TEMPORAL_PAYLOAD_KEY: '' }).TEMPORAL_PAYLOAD_KEY).toBeUndefined();
  });

  it('refuses to start in production without a key, empty included', () => {
    expect(issuePaths(prod)).toEqual(['TEMPORAL_PAYLOAD_KEY']);
    expect(issuePaths({ ...prod, TEMPORAL_PAYLOAD_KEY: '' })).toEqual(['TEMPORAL_PAYLOAD_KEY']);
    expect(configSchema.safeParse({ ...prod, TEMPORAL_PAYLOAD_KEY: PAYLOAD_KEY }).success).toBe(
      true,
    );
  });

  it('refuses a malformed key in every environment without echoing it', () => {
    for (const bad of ['0123456789abcdef0123456789abcdef0123456789abcdef', 'k1:c2hvcnQ=']) {
      const res = configSchema.safeParse({ TEMPORAL_PAYLOAD_KEY: bad });
      expect(res.success).toBe(false);
      expect(JSON.stringify(res.error?.issues)).not.toContain(bad);
    }
  });
});
