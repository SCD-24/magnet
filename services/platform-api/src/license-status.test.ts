import type { Client } from '@connectrpc/connect';
import type { Agents } from '@magnet/guard-proto';
import type { ServerResponse } from 'node:http';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { readLicense } from './license-status.js';
import { sendMe } from './me.js';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-01T00:00:00Z');
const INSTANCE_ID = '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10';

/** A pool whose one query answers the instance row (or throws, or answers no row). */
function poolWith(first: Date | 'none' | Error): pg.Pool & { query: ReturnType<typeof vi.fn> } {
  const query = vi.fn(() => {
    if (first instanceof Error) return Promise.reject(first);
    const rows = first === 'none' ? [] : [{ instance_id: INSTANCE_ID, first_started_at: first }];
    return Promise.resolve({ rows });
  });
  return { query } as unknown as pg.Pool & { query: ReturnType<typeof vi.fn> };
}

const startedDaysAgo = (days: number): Date => new Date(NOW - days * DAY_MS);

describe('readLicense: administrator', () => {
  it('is trial with the end date and the instance id when no key is set', async () => {
    const license = await readLicense({ pool: poolWith(startedDaysAgo(10)), now: () => NOW }, true);
    expect(license).toEqual({
      state: 'trial',
      trialEndsAt: new Date(NOW + 20 * DAY_MS).toISOString(),
      instanceId: INSTANCE_ID,
      keySource: 'environment',
    });
  });

  it('is unregistered from day 30, and an empty key counts as no key', async () => {
    const license = await readLicense(
      { pool: poolWith(startedDaysAgo(30)), licenseKey: '  \n', now: () => NOW },
      true,
    );
    expect(license).toEqual({
      state: 'unregistered',
      instanceId: INSTANCE_ID,
      keySource: 'environment',
    });
  });

  it('is invalid for a key that does not verify, also during the trial, and never echoes it', async () => {
    const key = 'not-a-license-key-SECRET';
    const license = await readLicense(
      { pool: poolWith(startedDaysAgo(1)), licenseKey: key, now: () => NOW },
      true,
    );
    expect(license).toEqual({
      state: 'invalid',
      instanceId: INSTANCE_ID,
      keySource: 'environment',
    });
    expect(JSON.stringify(license)).not.toContain('SECRET');
  });

  it('reads the clock when no test clock is given', async () => {
    const license = await readLicense({ pool: poolWith(new Date()) }, true);
    expect(license).toMatchObject({ state: 'trial' });
  });
});

describe('readLicense: everyone else', () => {
  it.each([
    ['trial', startedDaysAgo(1), undefined],
    ['unregistered', startedDaysAgo(90), undefined],
    ['invalid', startedDaysAgo(1), 'junk'],
  ])('gets the state only (%s)', async (state, started, licenseKey) => {
    const license = await readLicense(
      { pool: poolWith(started), licenseKey, now: () => NOW },
      false,
    );
    expect(license).toEqual({ state });
    expect(JSON.stringify(license)).not.toContain(INSTANCE_ID);
  });
});

describe('readLicense: failures', () => {
  it.each([
    ['a failed query', new Error('connection refused')],
    ['a missing row', 'none' as const],
  ])('answers undefined on %s, logs once and never throws', async (_label, outcome) => {
    const warn = vi.fn();
    const logger = { warn } as unknown as NonNullable<Parameters<typeof readLicense>[0]['logger']>;
    expect(await readLicense({ pool: poolWith(outcome), logger }, true)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('licenseKey');
  });
});

/** GET /v1/me body for a caller. */
async function meBody(
  pool: pg.Pool,
  isAdmin: boolean,
  licenseKey?: string,
): Promise<Record<string, unknown>> {
  const end = vi.fn();
  const res = { writeHead: vi.fn(), end } as unknown as ServerResponse;
  const deps = { pool, agents: {} as Client<typeof Agents>, licenseKey, now: () => NOW };
  await sendMe(deps, { userId: 'u1', username: 'alice', defaultAgentId: 'a1', isAdmin }, res);
  return JSON.parse(end.mock.calls[0]?.[0] as string) as Record<string, unknown>;
}

describe('GET /v1/me license', () => {
  it('gives an administrator the details and everyone else the state only', async () => {
    const admin = await meBody(poolWith(startedDaysAgo(5)), true);
    expect(admin.license).toMatchObject({ state: 'trial', instanceId: INSTANCE_ID });
    const member = await meBody(poolWith(startedDaysAgo(5)), false);
    expect(member.license).toEqual({ state: 'trial' });
  });

  it('leaves license out when the instance row cannot be read, and the rest still answers', async () => {
    const body = await meBody(poolWith(new Error('down')), true);
    expect(body).not.toHaveProperty('license');
    expect(body).toMatchObject({ userId: 'u1', isAdmin: true });
  });
});
