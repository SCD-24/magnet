import { DEVELOPER_SETUP_KEY } from '@magnet/api-contract/setups';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { defaultDevGate } from './dev-gate-default.js';
import type { DevGateDefaultDeps } from './dev-gate-default.js';

const USER = ulid();
const AGENT = ulid();

/** A pool whose switch call fails when `failing`. */
function pool(failing = false) {
  return fakePool({
    handler: (sql) =>
      failing && sql.includes('dev_agent_setting_set') ? new Error('boom') : undefined,
  });
}

/**
 * A pool that runs the one-statement default like the store would: the switch is written only
 * while the agent's own require_gate is absent; `own` is that value, if any.
 */
function storePool(own?: boolean) {
  let value = own;
  const p = fakePool({
    handler: (sql) => {
      if (!sql.includes('dev_agent_setting_set')) return undefined;
      if (value !== undefined || !/<> 'agent'/.test(sql)) return [];
      value = true;
      return [{}];
    },
  });
  return { ...p, value: () => value };
}

const setCalls = (p: ReturnType<typeof fakePool>) =>
  p.calls.filter((c) => c.sql.includes('dev_agent_setting_set'));

describe('defaultDevGate', () => {
  it('switches the requirement on for the Developer setup of an agent with no row', async () => {
    const p = pool();
    await defaultDevGate(
      { pool: p.pool, nativeDevelopment: true },
      USER,
      AGENT,
      DEVELOPER_SETUP_KEY,
    );
    expect(setCalls(p)).toHaveLength(1);
    expect(setCalls(p)[0]?.sql).toContain('dev_agent_setting_set($1, true, NULL)');
    expect(setCalls(p)[0]?.params).toEqual([AGENT]);
    expect(p.calls.map((c) => c.sql)).toContain('SET LOCAL ROLE platform_api_plans');
  });

  it('only asks for the switch while the agent has no own value, read from the store', async () => {
    const p = pool();
    await defaultDevGate(
      { pool: p.pool, nativeDevelopment: true },
      USER,
      AGENT,
      DEVELOPER_SETUP_KEY,
    );
    expect(setCalls(p)[0]?.sql).toMatch(
      /WHERE coalesce\(runtime\.dev_settings_for\(\$1, NULL\) -> 'require_gate' ->> 'source'/,
    );
    expect(setCalls(p)[0]?.sql).not.toContain('FROM runtime.dev_agent_setting');
  });

  it('locks the user scope then the agent scope in its transaction before the read', async () => {
    const p = pool();
    await defaultDevGate(
      { pool: p.pool, nativeDevelopment: true },
      USER,
      AGENT,
      DEVELOPER_SETUP_KEY,
    );
    const steps = p.calls.flatMap(({ sql, params }) => {
      if (sql.includes('pg_advisory_xact_lock')) return [['lock', ...params]];
      if (sql.includes('dev_agent_setting_set')) return [['read and write']];
      return ['BEGIN', 'COMMIT'].includes(sql) ? [[sql]] : [];
    });
    expect(steps).toEqual([
      ['BEGIN'],
      ['lock', 'user', ''],
      ['lock', 'agent', AGENT],
      ['read and write'],
      ['COMMIT'],
    ]);
  });

  it.each([
    ['no own value', undefined, true],
    ['an own value false', false, false],
  ])('with %s the switch ends up %s', async (_name, own, ends) => {
    const p = storePool(own);
    const d = { pool: p.pool, nativeDevelopment: true };
    await defaultDevGate(d, USER, AGENT, DEVELOPER_SETUP_KEY);
    expect(p.value()).toBe(own === undefined ? ends : own);
  });

  it.each([
    ['another setup', 'qa'],
    ['no setup (removed)', undefined],
  ])('does nothing for %s', async (_name, key) => {
    const p = pool();
    await defaultDevGate({ pool: p.pool, nativeDevelopment: true }, USER, AGENT, key);
    expect(p.calls).toHaveLength(0);
  });

  it.each([false, undefined])('does nothing with the flag %s', async (flag) => {
    const p = pool();
    await defaultDevGate(
      { pool: p.pool, nativeDevelopment: flag },
      USER,
      AGENT,
      DEVELOPER_SETUP_KEY,
    );
    expect(p.calls).toHaveLength(0);
  });

  it.each([
    ['the write fails', (p: ReturnType<typeof fakePool>): DevGateDefaultDeps => ({ pool: p.pool })],
    ['there is no pool', (): DevGateDefaultDeps => ({})],
  ])('logs and does not throw when %s', async (_name, make) => {
    const warn = vi.fn();
    const logger = { warn } as unknown as DevGateDefaultDeps['logger'];
    const d = { ...make(pool(true)), nativeDevelopment: true, logger };
    await expect(defaultDevGate(d, USER, AGENT, DEVELOPER_SETUP_KEY)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: AGENT }),
      'developer gate default not set',
    );
  });
});
