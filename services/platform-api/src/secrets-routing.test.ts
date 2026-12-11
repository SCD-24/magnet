import { Code, ConnectError } from '@connectrpc/connect';
import { SecretSummary } from '@magnet/api-contract/secrets';
import { describe, expect, it } from 'vitest';
import {
  AGENT_A,
  AGENT_B,
  CREATE,
  FAKE_VALUE,
  OTHER,
  PG_UNIQUE_VIOLATION,
  ROUTE_OPEN,
  USER,
  call,
  db,
  deleteSecret,
  getAgent,
  logLines,
  putHostRoutes,
  putSecret,
  seed,
  useSecretsHarness,
} from './secrets-harness.js';
import {
  HTTP_BAD_GATEWAY,
  HTTP_BAD_REQUEST,
  HTTP_CONFLICT,
  HTTP_CREATED,
  HTTP_FORBIDDEN,
  HTTP_NOT_FOUND,
  HTTP_OK,
  HTTP_UNAVAILABLE,
} from './secrets-harness.js';
import { PUT_HOST_ROUTES_TIMEOUT_MS } from './secrets-gateway.js';

useSecretsHarness();

const DEADLINE = { timeoutMs: PUT_HOST_ROUTES_TIMEOUT_MS };

describe('POST /v1/secrets routing', () => {
  it('stores the routing fields, canonical, and returns them in the summary', async () => {
    const body = {
      ...CREATE,
      pathPrefixes: ['/Repos/Acme/'],
      agentIds: [AGENT_A],
      unscopedDefault: true,
      respectExistingAuth: true,
    };
    const res = await call('POST', '/v1/secrets', body);
    expect(res.status).toBe(HTTP_CREATED);
    const want = {
      ...{ pathPrefixes: ['/repos/acme'], agentIds: [AGENT_A] },
      ...{ unscopedDefault: true, respectExistingAuth: true },
    };
    expect(SecretSummary.parse(await res.json())).toMatchObject(want);
    expect(db.rows[0]).toMatchObject({ path_prefixes: ['/repos/acme'], agent_ids: [AGENT_A] });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT_A });
    const route = { handle: 'user.github', prefixes: ['/repos/acme'], agents: [AGENT_A] };
    expect(putSecret.mock.calls[0]?.[0].routes).toEqual([
      { ...route, unscopedDefault: true, respectExistingAuth: true, askEachTime: false },
    ]);
  });

  it('answers 400 naming agentIds for an agent the caller does not own, and stores nothing', async () => {
    getAgent.mockRejectedValue(new ConnectError('no', Code.NotFound));
    const res = await call('POST', '/v1/secrets', { ...CREATE, agentIds: [AGENT_A] });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.json()).toMatchObject({
      code: 'invalid_body',
      message: 'invalid fields: agentIds',
    });
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows).toEqual([]);
  });

  it('answers 502 when the agent registry fails', async () => {
    getAgent.mockRejectedValue(new ConnectError('down', Code.Unavailable));
    const res = await call('POST', '/v1/secrets', { ...CREATE, agentIds: [AGENT_A] });
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    expect(db.rows).toEqual([]);
  });

  it.each([
    ['a shared prefix', { pathPrefixes: ['/a'] }, { path_prefixes: ['/a'] }, 'on prefix /a'],
    ['the host default', {}, {}, 'on the host default'],
    ['an overlapping agent', { agentIds: [AGENT_A] }, { agent_ids: [AGENT_A, AGENT_B] }, 'default'],
  ])('answers 409 naming the secret it conflicts with: %s', async (_, body, over, where) => {
    seed(USER, { name: 'taken', host: 'api.github.com', status: 'set', ...over });
    const res = await call('POST', '/v1/secrets', { ...CREATE, ...body });
    expect(res.status).toBe(HTTP_CONFLICT);
    const json = (await res.json()) as { code: string; message: string };
    expect(json.code).toBe('secret_conflict');
    expect(json.message).toContain('"taken"');
    expect(json.message).toContain(where);
    expect(putSecret).not.toHaveBeenCalled();
  });

  it('allows a second secret on the host when prefix or agents do not overlap', async () => {
    seed(USER, { name: 'a', host: 'api.github.com', status: 'set', path_prefixes: ['/a'] });
    seed(USER, { name: 'b', host: 'api.github.com', status: 'set', agent_ids: [AGENT_B] });
    const body = { ...CREATE, pathPrefixes: ['/b'], agentIds: [AGENT_A] };
    expect((await call('POST', '/v1/secrets', body)).status).toBe(HTTP_CREATED);
    expect(putSecret.mock.calls[0]?.[0].routes).toHaveLength(3);
  });

  it('names the secret from the trigger DETAIL when a concurrent write wins', async () => {
    db.raise = Object.assign(new Error('route'), {
      ...{ code: PG_UNIQUE_VIOLATION, constraint: 'user_secret_route_conflict', detail: 'racer' },
    });
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_CONFLICT);
    const json = (await res.json()) as { code: string; message: string };
    expect(json.code).toBe('secret_conflict');
    expect(json.message).toContain('"racer"');
  });
});

describe('PUT /v1/secrets/:id/value routes', () => {
  it('sends the routes of the set secrets on the host, this one included', async () => {
    const host = 'h.example.com';
    seed(USER, { name: 'one', host, status: 'set', path_prefixes: ['/x'], agent_ids: [AGENT_A] });
    seed(USER, { name: 'old', host, status: 'revoked' });
    seed(USER, { name: 'wait', host, status: 'pending', path_prefixes: ['/p'] });
    seed(USER, { name: 'other', host: 'o.example.com', status: 'set' });
    const mine = seed(USER, { name: 'mine', host, status: 'set', path_prefixes: ['/y'] });
    await call('PUT', `/v1/secrets/${mine.id}/value`, { value: FAKE_VALUE });
    const routes = putSecret.mock.calls[0]?.[0].routes as { handle: string }[];
    expect(routes.map((r) => r.handle).sort()).toEqual(['user.mine', 'user.one']);
    expect(routes.find((r) => r.handle === 'user.one')).toMatchObject({
      ...{ prefixes: ['/x'], agents: [AGENT_A] },
    });
  });
});

describe('DELETE /v1/secrets/:id routes', () => {
  it('carries ask_each_time of a remaining secret into its route (G1)', async () => {
    const host = 'h.example.com';
    const gone = seed(USER, { name: 'gone', host, status: 'set', path_prefixes: ['/a'] });
    seed(USER, { name: 'asks', host, status: 'set', path_prefixes: ['/b'], ask_each_time: true });
    await call('DELETE', `/v1/secrets/${gone.id}`);
    expect(deleteSecret).toHaveBeenCalledWith({
      ...{ userId: USER, name: 'gone' },
      routes: [{ ...ROUTE_OPEN, handle: 'user.asks', prefixes: ['/b'], askEachTime: true }],
    });
  });

  it('sends the routes that remain on the host, without the revoked secret', async () => {
    const host = 'h.example.com';
    const gone = seed(USER, { name: 'gone', host, status: 'set', path_prefixes: ['/a'] });
    seed(USER, {
      name: 'stays',
      host,
      status: 'set',
      path_prefixes: ['/b'],
      respect_existing_auth: true,
    });
    seed(USER, { name: 'wait', host, status: 'pending', path_prefixes: ['/c'] });
    await call('DELETE', `/v1/secrets/${gone.id}`);
    expect(deleteSecret).toHaveBeenCalledWith({
      ...{ userId: USER, name: 'gone' },
      routes: [
        { ...ROUTE_OPEN, handle: 'user.stays', prefixes: ['/b'], respectExistingAuth: true },
      ],
    });
  });
});

describe('PATCH /v1/secrets/:id/routing', () => {
  const HOST = 'api.github.com';
  const patch = (id: string, body: unknown) => call('PATCH', `/v1/secrets/${id}/routing`, body);
  const errorOf = async (res: Response) => (await res.json()) as { code: string; message: string };

  it('updates the row, sends the host routes and returns the summary without a value', async () => {
    const mine = seed(USER, { name: 'mine', host: HOST, status: 'set' });
    seed(USER, { name: 'other', host: HOST, status: 'set', path_prefixes: ['/o'] });
    const res = await patch(mine.id, { pathPrefixes: ['/Repos/Acme/'], agentIds: [AGENT_A] });
    expect(res.status).toBe(HTTP_OK);
    const text = JSON.stringify(await res.json());
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({
      ...{ pathPrefixes: ['/repos/acme'], agentIds: [AGENT_A] },
    });
    expect(text).not.toContain(FAKE_VALUE);
    expect(db.rows.find((r) => r.id === mine.id)).toMatchObject({ path_prefixes: ['/repos/acme'] });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT_A });
    const req = putHostRoutes.mock.calls[0]?.[0];
    expect(req).toMatchObject({ userId: USER, host: HOST });
    const handles = (req?.routes as { handle: string }[]).map((r) => r.handle).sort();
    expect(handles).toEqual(['user.mine', 'user.other']);
    expect(logLines.join('')).not.toContain(FAKE_VALUE);
  });

  it('rewrites the host index when askEachTime changes, and returns the flag (#45)', async () => {
    const mine = seed(USER, { name: 'mine', host: HOST, status: 'set' });
    const res = await patch(mine.id, { askEachTime: true });
    expect(res.status).toBe(HTTP_OK);
    expect(SecretSummary.parse(await res.json())).toMatchObject({ askEachTime: true });
    expect(db.rows[0]).toMatchObject({ ask_each_time: true });
    expect(putHostRoutes).toHaveBeenCalledTimes(1);
    expect(putHostRoutes).toHaveBeenCalledWith(
      {
        ...{ userId: USER, host: HOST },
        routes: [{ ...ROUTE_OPEN, handle: 'user.mine', askEachTime: true }],
      },
      DEADLINE,
    );
    putHostRoutes.mockClear();
    const stepUp = 'good-a-stepup';
    const off = await call(
      'PATCH',
      `/v1/secrets/${mine.id}/routing`,
      { askEachTime: false },
      stepUp,
    );
    expect(off.status).toBe(HTTP_OK);
    expect(db.rows[0]).toMatchObject({ ask_each_time: false });
    expect(putHostRoutes).toHaveBeenCalledWith(
      {
        ...{ userId: USER, host: HOST },
        routes: [{ ...ROUTE_OPEN, handle: 'user.mine', askEachTime: false }],
      },
      DEADLINE,
    );
  });

  describe('turning askEachTime off (needs a fresh step-up, #45)', () => {
    const STEP_UP = 'good-a-stepup';
    const off = (id: string, token?: string) =>
      call('PATCH', `/v1/secrets/${id}/routing`, { askEachTime: false }, token);

    it('refuses without a step-up: 403, row unchanged, no gateway call', async () => {
      const mine = seed(USER, { host: HOST, status: 'set', ask_each_time: true });
      const res = await off(mine.id);
      expect(res.status).toBe(HTTP_FORBIDDEN);
      expect(await errorOf(res)).toMatchObject({ code: 'step_up_required' });
      expect(db.rows[0]).toMatchObject({ ask_each_time: true });
      expect(putHostRoutes).not.toHaveBeenCalled();
    });

    it('refuses on a pending secret too, and when other fields ride along', async () => {
      const pending = seed(USER, { host: HOST, status: 'pending', ask_each_time: true });
      expect((await off(pending.id)).status).toBe(HTTP_FORBIDDEN);
      const set = seed(USER, {
        name: 'b',
        host: 'b.example.com',
        status: 'set',
        ask_each_time: true,
      });
      const res = await call('PATCH', `/v1/secrets/${set.id}/routing`, {
        askEachTime: false,
        unscopedDefault: true,
      });
      expect(res.status).toBe(HTTP_FORBIDDEN);
      expect(db.rows.map((r) => r.ask_each_time)).toEqual([true, true]);
      expect(db.rows[1]).toMatchObject({ unscoped_default: false });
    });

    it('goes ahead with a fresh step-up and sends the host routes with the flag off', async () => {
      const mine = seed(USER, { name: 'mine', host: HOST, status: 'set', ask_each_time: true });
      expect((await off(mine.id, STEP_UP)).status).toBe(HTTP_OK);
      expect(db.rows[0]).toMatchObject({ ask_each_time: false });
      expect(putHostRoutes).toHaveBeenCalledWith(
        {
          ...{ userId: USER, host: HOST },
          routes: [{ ...ROUTE_OPEN, handle: 'user.mine', askEachTime: false }],
        },
        DEADLINE,
      );
    });

    it('needs none when the flag is already off, or when turning it on', async () => {
      const mine = seed(USER, { host: HOST, status: 'set', ask_each_time: false });
      expect((await off(mine.id)).status).toBe(HTTP_OK);
      const res = await call('PATCH', `/v1/secrets/${mine.id}/routing`, { askEachTime: true });
      expect(res.status).toBe(HTTP_OK);
      expect(db.rows[0]).toMatchObject({ ask_each_time: true });
    });

    it('needs none for other routing changes on a secret that asks each time', async () => {
      const mine = seed(USER, { host: HOST, status: 'set', ask_each_time: true });
      const res = await call('PATCH', `/v1/secrets/${mine.id}/routing`, { unscopedDefault: true });
      expect(res.status).toBe(HTTP_OK);
      expect(db.rows[0]).toMatchObject({ ask_each_time: true, unscoped_default: true });
    });
  });

  it('sends every route of the host, with the flag only on the patched secret', async () => {
    const mine = seed(USER, { name: 'mine', host: HOST, status: 'set', path_prefixes: ['/m'] });
    seed(USER, { name: 'other', host: HOST, status: 'set', path_prefixes: ['/o'] });
    await patch(mine.id, { askEachTime: true });
    const routes = putHostRoutes.mock.calls[0]?.[0].routes as { handle: string }[];
    expect(routes).toEqual([
      { ...ROUTE_OPEN, handle: 'user.mine', prefixes: ['/m'], askEachTime: true },
      { ...ROUTE_OPEN, handle: 'user.other', prefixes: ['/o'], askEachTime: false },
    ]);
  });

  it('stores askEachTime of a pending secret, and the later value upload sends it', async () => {
    const mine = seed(USER, { name: 'mine', host: HOST, status: 'pending' });
    expect((await patch(mine.id, { askEachTime: true })).status).toBe(HTTP_OK);
    expect(db.rows[0]).toMatchObject({ ask_each_time: true });
    expect(putHostRoutes).not.toHaveBeenCalled();
    await call('PUT', `/v1/secrets/${mine.id}/value`, { value: FAKE_VALUE });
    expect(putSecret.mock.calls[0]?.[0].routes).toEqual([
      { ...ROUTE_OPEN, handle: 'user.mine', askEachTime: true },
    ]);
  });

  it('rolls askEachTime back and answers 502 when the gateway fails', async () => {
    putHostRoutes.mockRejectedValue(new ConnectError('boom', Code.Internal));
    const mine = seed(USER, { host: HOST, status: 'set' });
    expect((await patch(mine.id, { askEachTime: true })).status).toBe(HTTP_BAD_GATEWAY);
    expect(db.rows[0]).toMatchObject({ ask_each_time: false });
  });

  it('refuses a non-boolean askEachTime', async () => {
    const mine = seed(USER, { host: HOST, status: 'set' });
    const res = await patch(mine.id, { askEachTime: 'yes' });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('does not accept askEachTime when a secret is created', async () => {
    const res = await call('POST', '/v1/secrets', { ...CREATE, askEachTime: true });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(db.rows).toEqual([]);
  });

  it('edits a pending secret without calling the gateway', async () => {
    const mine = seed(USER, { host: HOST, status: 'pending' });
    const res = await patch(mine.id, { unscopedDefault: true });
    expect(res.status).toBe(HTTP_OK);
    expect(db.rows[0]).toMatchObject({ unscoped_default: true });
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty body', {}],
    ['an unknown field', { name: 'x' }],
    ['a bad prefix', { pathPrefixes: ['no-slash'] }],
  ])('answers 400 invalid_body for %s', async (_, body) => {
    const mine = seed(USER, { host: HOST, status: 'set' });
    const res = await patch(mine.id, body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect((await errorOf(res)).code).toBe('invalid_body');
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('answers 400 naming agentIds for an agent the caller does not own', async () => {
    getAgent.mockRejectedValue(new ConnectError('no', Code.NotFound));
    const mine = seed(USER, { host: HOST, status: 'set' });
    const res = await patch(mine.id, { agentIds: [AGENT_A] });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect((await errorOf(res)).message).toBe('invalid fields: agentIds');
    expect(db.rows[0]?.agent_ids).toEqual([]);
  });

  it('answers 409 secret_revoked for a revoked secret', async () => {
    const mine = seed(USER, { host: HOST, status: 'revoked' });
    const res = await patch(mine.id, { unscopedDefault: true });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect((await errorOf(res)).code).toBe('secret_revoked');
  });

  it.each([
    ['a prefix', { pathPrefixes: ['/a'] }, { path_prefixes: ['/a'] }, 'on prefix /a'],
    ['the host default', { unscopedDefault: true }, {}, 'on the host default'],
  ])('answers 409 naming the other secret: %s', async (_, body, over, where) => {
    seed(USER, { name: 'taken', host: HOST, status: 'set', ...over });
    const mine = seed(USER, { name: 'mine', host: HOST, status: 'set', path_prefixes: ['/m'] });
    const res = await patch(mine.id, body);
    expect(res.status).toBe(HTTP_CONFLICT);
    const json = await errorOf(res);
    expect(json.code).toBe('secret_conflict');
    expect(json.message).toContain('"taken"');
    expect(json.message).toContain(where);
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('does not conflict with the secret itself', async () => {
    const mine = seed(USER, { host: HOST, status: 'set', path_prefixes: ['/a'] });
    expect((await patch(mine.id, { pathPrefixes: ['/a'] })).status).toBe(HTTP_OK);
  });

  it('names the secret from the trigger DETAIL when a concurrent write wins', async () => {
    const mine = seed(USER, { host: HOST, status: 'set' });
    db.raise = Object.assign(new Error('route'), {
      ...{ code: PG_UNIQUE_VIOLATION, constraint: 'user_secret_route_conflict', detail: 'racer' },
    });
    const res = await patch(mine.id, { pathPrefixes: ['/a'] });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect((await errorOf(res)).message).toContain('"racer"');
  });

  it('puts a deadline on PutHostRoutes and answers 503, rolled back, when it is missed', async () => {
    putHostRoutes.mockRejectedValue(new ConnectError('slow secret detail', Code.DeadlineExceeded));
    const mine = seed(USER, { host: HOST, status: 'set', path_prefixes: ['/a'] });
    const res = await patch(mine.id, { pathPrefixes: ['/b'] });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(JSON.stringify(await res.json())).not.toContain('slow secret detail');
    expect(db.rows[0]?.path_prefixes).toEqual(['/a']);
    expect(putHostRoutes.mock.calls[0]?.[1]).toEqual(DEADLINE);
  });

  it('rolls the row back and answers 502 when the gateway fails', async () => {
    putHostRoutes.mockRejectedValue(new ConnectError('boom secret detail', Code.Internal));
    const mine = seed(USER, { host: HOST, status: 'set', path_prefixes: ['/a'] });
    const res = await patch(mine.id, { pathPrefixes: ['/b'] });
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    const json = await errorOf(res);
    expect(json).toMatchObject({ code: 'bad_gateway', message: 'secret store error' });
    expect(db.rows[0]?.path_prefixes).toEqual(['/a']);
  });

  it("answers 404 for an unknown id and for another user's secret", async () => {
    const theirs = seed(OTHER, { host: HOST, status: 'set' });
    for (const id of [theirs.id, 'not-a-uuid', '11111111-1111-4111-8111-111111111111']) {
      const res = await patch(id, { unscopedDefault: true });
      expect(res.status).toBe(HTTP_NOT_FOUND);
    }
    expect(putHostRoutes).not.toHaveBeenCalled();
  });
});
