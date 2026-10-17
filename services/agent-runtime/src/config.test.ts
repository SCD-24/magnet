import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { agentMessageLimits, configSchema } from './config.js';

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

  it('accepts the full URL + TLS set', () => {
    expect(configSchema.parse(TLS).RUNTIME_TLS_CA).toBe('a');
  });

  it('rejects a partial set', () => {
    expect(configSchema.safeParse({ RUNTIME_TLS_CERT: 'c' }).success).toBe(false);
    expect(configSchema.safeParse({ TOOL_REGISTRY_URL: 'https://t' }).success).toBe(false);
  });

  it('requires the tool-registry settings in production', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'd',
      REGISTRY_URL: 'r',
      MEMORY_ENGINE_URL: 'm',
    });
    const paths = res.success ? [] : res.error.issues.map((i) => i.path[0]);
    expect(res.success).toBe(false);
    expect(paths).toEqual(expect.arrayContaining(Object.keys(TLS)));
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

  it('defaults the room wake cap to 3 and reads it from the environment', () => {
    expect(configSchema.parse({}).ROOM_MAX_WAKES_PER_MESSAGE).toBe(3);
    expect(configSchema.parse({ ROOM_MAX_WAKES_PER_MESSAGE: '5' }).ROOM_MAX_WAKES_PER_MESSAGE).toBe(
      5,
    );
    expect(configSchema.safeParse({ ROOM_MAX_WAKES_PER_MESSAGE: '0' }).success).toBe(false);
  });

  it('accepts production with everything set', () => {
    const res = configSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: 'd',
      REGISTRY_URL: 'r',
      MEMORY_ENGINE_URL: 'm',
      ...TLS,
    });
    expect(res.success).toBe(true);
  });
});
