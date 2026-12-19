import { SecretSummary } from '@magnet/api-contract/secrets';
import { describe, expect, it } from 'vitest';
import {
  CREATE,
  FAKE_VALUE,
  HTTP_BAD_REQUEST,
  HTTP_CONFLICT,
  HTTP_FORBIDDEN,
  HTTP_OK,
  USER,
  call,
  db,
  putHostRoutes,
  seed,
  useSecretsHarness,
} from './secrets-harness.js';

useSecretsHarness();

const HOST = 'api.github.com';
const patch = (id: string, body: unknown) => call('PATCH', `/v1/secrets/${id}/routing`, body);
const errorOf = async (res: Response) => (await res.json()) as { code: string; message: string };

describe('allowUnattended (#198)', () => {
  const STEP_UP = 'good-a-stepup';
  const set = (id: string, on: boolean, token?: string) =>
    call('PATCH', `/v1/secrets/${id}/routing`, { allowUnattended: on }, token);

  it('needs a fresh step-up to turn on: 403, row unchanged, no gateway call', async () => {
    const mine = seed(USER, { host: HOST, status: 'set' });
    const res = await set(mine.id, true);
    expect(res.status).toBe(HTTP_FORBIDDEN);
    expect(await errorOf(res)).toMatchObject({ code: 'step_up_required' });
    expect(db.rows[0]).toMatchObject({ allow_unattended: false });
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('turns on with a fresh step-up and returns the flag, never a value', async () => {
    const mine = seed(USER, { name: 'mine', host: HOST, status: 'set' });
    const res = await set(mine.id, true, STEP_UP);
    expect(res.status).toBe(HTTP_OK);
    const text = JSON.stringify(await res.json());
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({ allowUnattended: true });
    expect(text).not.toContain(FAKE_VALUE);
    expect(db.rows[0]).toMatchObject({ allow_unattended: true, ask_each_time: false });
  });

  it('turns off without a step-up', async () => {
    const mine = seed(USER, { host: HOST, status: 'set', allow_unattended: true });
    expect((await set(mine.id, false)).status).toBe(HTTP_OK);
    expect(db.rows[0]).toMatchObject({ allow_unattended: false });
  });

  it('refuses to turn on beside ask each time: 409, nothing changes', async () => {
    const mine = seed(USER, { host: HOST, status: 'set', ask_each_time: true });
    const res = await set(mine.id, true, STEP_UP);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await errorOf(res)).toMatchObject({ code: 'unattended_exclusive' });
    expect(db.rows[0]).toMatchObject({ allow_unattended: false, ask_each_time: true });
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('refuses ask each time on beside the flag, and both in one body (400)', async () => {
    const mine = seed(USER, { host: HOST, status: 'set', allow_unattended: true });
    const res = await patch(mine.id, { askEachTime: true });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await errorOf(res)).toMatchObject({ code: 'unattended_exclusive' });
    expect(db.rows[0]).toMatchObject({ allow_unattended: true, ask_each_time: false });
    const both = await call(
      'PATCH',
      `/v1/secrets/${mine.id}/routing`,
      { askEachTime: true, allowUnattended: true },
      STEP_UP,
    );
    expect(both.status).toBe(HTTP_BAD_REQUEST);
  });

  it('lets one change swap ask each time off for the flag on', async () => {
    const mine = seed(USER, { host: HOST, status: 'set', ask_each_time: true });
    const body = { askEachTime: false, allowUnattended: true };
    const res = await call('PATCH', `/v1/secrets/${mine.id}/routing`, body, STEP_UP);
    expect(res.status).toBe(HTTP_OK);
    expect(db.rows[0]).toMatchObject({ allow_unattended: true, ask_each_time: false });
  });

  it('is not a field of a new secret: the create route stores the default', async () => {
    const res = await call('POST', '/v1/secrets', { ...CREATE, allowUnattended: true });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(db.rows).toHaveLength(0);
  });
});
