import { Code } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER,
  call,
  getAgentNotificationPrefs,
  installHarness,
  notificationsPath,
  putJson,
  reject,
  result,
  setAgentNotificationPrefs,
  start,
} from './agent-notifications-harness.js';

installHarness();

const HTTP_BAD_REQUEST = 400;
const good = {
  quiet_start_min: 1320,
  quiet_end_min: 420,
  timezone: 'Europe/Berlin',
  batch_window_secs: 900,
  expected_version: 2,
};
const stored = {
  quietStartMin: 1320,
  quietEndMin: 420,
  timezone: 'Europe/Berlin',
  batchWindowSecs: 900,
  version: 3,
};
const savedJson = {
  agent_id: AGENT,
  quiet_start_min: 1320,
  quiet_end_min: 420,
  timezone: 'Europe/Berlin',
  batch_window_secs: 900,
  version: 3,
};
const UNAVAILABLE = { code: 'registry_unavailable', message: 'registry unavailable' };

describe('GET /v1/agents/{id}/notifications', () => {
  it('returns stored settings in snake_case', async () => {
    getAgentNotificationPrefs.mockResolvedValue({ prefs: stored });
    expect(await result(await call('GET', notificationsPath()))).toEqual([200, savedJson]);
    expect(getAgentNotificationPrefs).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
  });

  it('returns defaults at version 0 when the registry has no prefs', async () => {
    getAgentNotificationPrefs.mockResolvedValue({});
    expect(await result(await call('GET', notificationsPath()))).toEqual([
      200,
      {
        agent_id: AGENT,
        quiet_start_min: null,
        quiet_end_min: null,
        timezone: 'UTC',
        batch_window_secs: 900,
        version: 0,
      },
    ]);
  });

  it('rejects a malformed agent id', async () => {
    const res = await call('GET', notificationsPath('nope'));
    expect(await result(res)).toEqual([
      HTTP_BAD_REQUEST,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
    expect(getAgentNotificationPrefs).not.toHaveBeenCalled();
  });

  it('maps registry NotFound to 404 and failures to 502', async () => {
    getAgentNotificationPrefs.mockImplementationOnce(() => reject(Code.NotFound));
    expect(await result(await call('GET', notificationsPath()))).toEqual([
      404,
      { code: 'not_found', message: 'agent not found' },
    ]);
    getAgentNotificationPrefs.mockImplementationOnce(() => reject(Code.Internal));
    expect(await result(await call('GET', notificationsPath()))).toEqual([502, UNAVAILABLE]);
  });
});

describe('PUT /v1/agents/{id}/notifications', () => {
  it('saves, forwarding expected_version, and returns the saved settings', async () => {
    setAgentNotificationPrefs.mockResolvedValue({ prefs: stored });
    expect(await result(await putJson(good))).toEqual([200, savedJson]);
    expect(setAgentNotificationPrefs).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      prefs: {
        quietStartMin: 1320,
        quietEndMin: 420,
        timezone: 'Europe/Berlin',
        batchWindowSecs: 900,
        version: 0,
      },
      expectedVersion: 2,
    });
  });

  it('forwards null quiet bounds as absent and accepts expected_version 0', async () => {
    setAgentNotificationPrefs.mockResolvedValue({ prefs: { ...stored, version: 1 } });
    const body = { ...good, quiet_start_min: null, quiet_end_min: null, expected_version: 0 };
    expect((await putJson(body)).status).toBe(200);
    const sent = setAgentNotificationPrefs.mock.calls[0]?.[0] as {
      prefs: { quietStartMin?: number; quietEndMin?: number };
      expectedVersion: number;
    };
    expect(sent.prefs.quietStartMin).toBeUndefined();
    expect(sent.prefs.quietEndMin).toBeUndefined();
    expect(sent.expectedVersion).toBe(0);
  });

  const missing = (key: string): object =>
    Object.fromEntries(Object.entries(good).filter(([k]) => k !== key));
  const bad: [string, unknown, string][] = [
    ['half-set quiet hours', { ...good, quiet_end_min: null }, 'quiet_start_min'],
    ['minute 1440', { ...good, quiet_start_min: 1440 }, 'quiet_start_min'],
    ['non-integer minute', { ...good, quiet_end_min: 1.5 }, 'quiet_end_min'],
    ['bad timezone', { ...good, timezone: 'Mars/Base' }, 'timezone'],
    ['empty timezone', { ...good, timezone: '' }, 'timezone'],
    ['batch below 60', { ...good, batch_window_secs: 59 }, 'batch_window_secs'],
    ['batch above 86400', { ...good, batch_window_secs: 86401 }, 'batch_window_secs'],
    ['negative version', { ...good, expected_version: -1 }, 'expected_version'],
    ['fractional version', { ...good, expected_version: 1.5 }, 'expected_version'],
    ['version over int32', { ...good, expected_version: 2147483648 }, 'expected_version'],
    ['missing expected_version', missing('expected_version'), 'expected_version'],
    ['missing quiet bound', missing('quiet_end_min'), 'quiet_end_min'],
    ['unknown key', { ...good, extra: 1 }, ''],
    ['legacy camelCase keys', { ...good, batchWindowSecs: 900 }, ''],
    ['non-object body', [], 'body'],
  ];
  it.each(bad)('rejects %s with 400 invalid_argument and field errors', async (_n, body, key) => {
    const [status, json] = await result(await putJson(body));
    expect(status).toBe(HTTP_BAD_REQUEST);
    const err = json as { code: string; message: string; fields: Record<string, string[]> };
    expect(err.code).toBe('invalid_argument');
    expect(err.message).toMatch(/^invalid fields: /);
    expect(Object.keys(err.fields).length).toBeGreaterThan(0);
    if (key !== '') expect(err.fields).toHaveProperty(key);
    expect(setAgentNotificationPrefs).not.toHaveBeenCalled();
  });

  it('rejects unparseable JSON and malformed ids without calling the registry', async () => {
    const res = await call('PUT', notificationsPath(), '{not json');
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_argument');
    expect((await putJson(good, 'nope')).status).toBe(HTTP_BAD_REQUEST);
    expect(setAgentNotificationPrefs).not.toHaveBeenCalled();
  });

  it('maps a stale version to 409 carrying the current settings', async () => {
    setAgentNotificationPrefs.mockImplementationOnce(() =>
      reject(Code.Aborted, 'version_conflict'),
    );
    getAgentNotificationPrefs.mockResolvedValue({ prefs: stored });
    expect(await result(await putJson(good))).toEqual([
      409,
      { code: 'version_conflict', message: 'version_conflict', notifications: savedJson },
    ]);
    expect(getAgentNotificationPrefs).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
  });

  it('answers 503 with Retry-After when the conflict read-back is unavailable', async () => {
    setAgentNotificationPrefs.mockImplementationOnce(() =>
      reject(Code.Aborted, 'version_conflict'),
    );
    getAgentNotificationPrefs.mockImplementationOnce(() => reject(Code.Unavailable));
    const res = await putJson(good);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await result(res)).toEqual([503, UNAVAILABLE]);
  });

  it('answers 502 when the conflict read-back fails otherwise', async () => {
    setAgentNotificationPrefs.mockImplementationOnce(() =>
      reject(Code.Aborted, 'version_conflict'),
    );
    getAgentNotificationPrefs.mockImplementationOnce(() => reject(Code.Internal));
    const res = await putJson(good);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(await result(res)).toEqual([502, UNAVAILABLE]);
  });

  it.each([
    [Code.InvalidArgument, 400, 'invalid_argument'],
    [Code.PermissionDenied, 403, 'forbidden'],
    [Code.NotFound, 404, 'not_found'],
    [Code.Unavailable, 503, 'registry_unavailable'],
    [Code.Internal, 502, 'registry_unavailable'],
  ])('maps registry %s to HTTP %s %s', async (code, status, errCode) => {
    setAgentNotificationPrefs.mockImplementationOnce(() => reject(code));
    const [s, json] = await result(await putJson(good));
    expect([s, (json as { code: string }).code]).toEqual([status, errCode]);
  });

  it('answers 404 for other methods on the path', async () => {
    const res = await call('DELETE', notificationsPath());
    expect(res.status).toBe(404);
  });
});

describe('without a registry client', () => {
  it('answers 503 registry_unavailable on GET and PUT', async () => {
    const s = await start(false);
    const origin = `http://127.0.0.1:${s.port}`;
    const get = await call('GET', notificationsPath(), undefined, origin);
    expect(await result(get)).toEqual([503, UNAVAILABLE]);
    const put = await call('PUT', notificationsPath(), JSON.stringify(good), origin);
    expect(await result(put)).toEqual([503, UNAVAILABLE]);
    await s.close();
  });
});
