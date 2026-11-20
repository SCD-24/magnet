import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { dispatchDevSettings, isDevSettingsRoute } from './dev-settings.js';
import type { DevSettingsDeps } from './dev-settings.js';

const USER = ulid();
const URL_PATH = '/v1/me/dev-settings';
const SET_SQL = 'SELECT runtime.dev_user_setting_set($1, $2) AS r';

/** A refusal as the pg driver raises it for RAISE EXCEPTION. */
const refusal = (message: string) => Object.assign(new Error(message), { code: 'P0001' });

/** A pool that keeps the setting like the table does; no row until the first write. */
function pool(start?: { follow_up: boolean; follow_up_days: number }) {
  let row = start;
  return fakePool({
    handler: (sql, params) => {
      if (sql === SET_SQL) {
        row = {
          follow_up: (params[0] as boolean | null) ?? row?.follow_up ?? true,
          follow_up_days: (params[1] as number | null) ?? row?.follow_up_days ?? 7,
        };
        return [{ r: row }];
      }
      if (!sql.includes('runtime.dev_settings_for')) return undefined;
      const user = (value: unknown) => ({ value, source: 'user' });
      return [
        {
          r: row
            ? { follow_up: user(row.follow_up), follow_up_days: user(row.follow_up_days) }
            : {},
        },
      ];
    },
  });
}

/** Sends one request through dispatchDevSettings. */
async function call(p: ReturnType<typeof fakePool>, method: string, body?: unknown, flag = true) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), { method, url: URL_PATH }) as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const deps: DevSettingsDeps = { pool: p.pool, nativeDevelopment: flag };
  const out = dispatchDevSettings(deps, USER, req, URL_PATH, res as unknown as ServerResponse);
  await out;
  const sent = res.end.mock.calls[0]?.[0];
  return {
    out,
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as Record<string, unknown>),
  };
}

describe('dev-settings routes', () => {
  it('match GET and PUT of the one path only', () => {
    expect(isDevSettingsRoute('GET', URL_PATH)).toBe(true);
    expect(isDevSettingsRoute('PUT', URL_PATH)).toBe(true);
    expect(isDevSettingsRoute('POST', URL_PATH)).toBe(false);
    expect(isDevSettingsRoute('GET', `${URL_PATH}/x`)).toBe(false);
  });

  it('are not claimed for another path', () => {
    const req = { method: 'GET' } as IncomingMessage;
    const out = dispatchDevSettings(
      { pool: pool().pool, nativeDevelopment: true },
      USER,
      req,
      '/v1/me/preferences',
      {} as ServerResponse,
    );
    expect(out).toBeNull();
  });

  it.each([
    ['GET', undefined],
    ['PUT', { follow_up: false }],
  ])('answer 404 not_found for %s with the flag off, touching nothing', async (method, body) => {
    const p = pool();
    const sent = await call(p, method, body, false);
    expect([sent.status, sent.body?.code]).toEqual([404, 'not_found']);
    expect(p.calls).toHaveLength(0);
  });

  it.each([{}, { follow_up_days: 0 }, { follow_up_days: 31 }, { follow_up: 'yes' }, { extra: 1 }])(
    'answer 422 invalid_body for the body %j, writing nothing',
    async (body) => {
      const p = pool();
      const sent = await call(p, 'PUT', body);
      expect([sent.status, sent.body?.code]).toEqual([422, 'invalid_body']);
      expect(p.calls.some((c) => c.sql === SET_SQL)).toBe(false);
    },
  );

  it('answer 422 for a missing body', async () => {
    expect((await call(pool(), 'PUT')).status).toBe(422);
  });

  it('read the defaults without a row, then each change as stored, as platform_api_plans', async () => {
    const p = pool();
    expect((await call(p, 'GET')).body).toEqual({ follow_up: true, follow_up_days: 7 });
    const days = await call(p, 'PUT', { follow_up_days: 30 });
    expect([days.status, days.body]).toEqual([200, { follow_up: true, follow_up_days: 30 }]);
    const off = await call(p, 'PUT', { follow_up: false });
    expect(off.body).toEqual({ follow_up: false, follow_up_days: 30 });
    const sqls = p.calls.map((c) => c.sql);
    expect(sqls.indexOf('SET LOCAL ROLE platform_api_plans')).toBeLessThan(sqls.indexOf(SET_SQL));
    expect(p.calls.filter((c) => c.sql === SET_SQL).map((c) => c.params)).toEqual([
      [null, 30],
      [false, null],
    ]);
  });

  it('answers 422 for a plan_invalid refusal and does not hide another database error', async () => {
    const bad = fakePool({
      handler: (sql) => (sql === SET_SQL ? refusal('plan_invalid') : undefined),
    });
    expect((await call(bad, 'PUT', { follow_up_days: 5 })).status).toBe(422);
    const broken = fakePool({
      handler: (sql) => (sql === SET_SQL ? new Error('boom') : undefined),
    });
    await expect(call(broken, 'PUT', { follow_up: true })).rejects.toThrow('boom');
  });
});
