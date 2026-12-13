import { randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { SecretSummary } from '@magnet/api-contract/secrets';
import { describe, expect, it } from 'vitest';

import {
  AGENT_A,
  CREATE,
  FAKE_VALUE,
  ROUTE_GITHUB,
  ROUTE_OPEN,
  OTHER,
  USER,
  call,
  db,
  deleteSecret,
  putSecret,
  seed,
  start,
  logLines,
  useSecretsHarness,
  HTTP_OK,
  HTTP_CREATED,
  HTTP_NO_CONTENT,
  HTTP_BAD_REQUEST,
  HTTP_NOT_FOUND,
  HTTP_CONFLICT,
  HTTP_BAD_GATEWAY,
  HTTP_UNAVAILABLE,
} from './secrets-harness.js';
import { SECRET_WRITE_TIMEOUT_MS } from './secrets-gateway.js';

useSecretsHarness();

describe('GET /v1/secrets', () => {
  it('lists only the caller rows and filters by status and task', async () => {
    const mine = seed(USER, { name: 'a', host: 'a.example.com', task_id: 'T1' });
    seed(USER, { name: 'b', host: 'b.example.com', status: 'set' });
    seed(OTHER, { name: 'c', host: 'c.example.com' });
    const all = (await (await call('GET', '/v1/secrets')).json()) as unknown[];
    expect(all.map((s) => SecretSummary.parse(s).name)).toEqual(['a', 'b']);
    const pending = await (await call('GET', '/v1/secrets?status=pending&taskId=T1')).json();
    expect(pending).toEqual([expect.objectContaining({ id: mine.id, status: 'pending' })]);
    expect(JSON.stringify(all)).not.toContain('value');
  });

  it('answers 400 for an unknown status', async () => {
    expect((await call('GET', '/v1/secrets?status=nope')).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('POST /v1/secrets', () => {
  it('stores the value through the gateway and keeps a set row without it', async () => {
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_CREATED);
    const text = await res.text();
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({ name: 'github', status: 'set' });
    expect(text).not.toContain(FAKE_VALUE);
    expect(putSecret).toHaveBeenCalledWith(
      {
        ...{ userId: USER, name: 'github', host: 'api.github.com', scheme: 'bearer' },
        header: '',
        username: '',
        value: FAKE_VALUE,
        routes: [ROUTE_GITHUB],
        generation: expect.any(BigInt),
      },
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ status: 'set' });
    expect(JSON.stringify(db.rows)).not.toContain(FAKE_VALUE);
  });

  it('rolls the row back and answers a fixed 502 when the gateway fails', async () => {
    putSecret.mockRejectedValue(new ConnectError(`boom ${FAKE_VALUE}`, Code.Internal));
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    expect(await res.json()).toMatchObject({ code: 'bad_gateway' });
    expect(db.rows).toEqual([]);
  });

  it('answers 409 when the gateway says AlreadyExists, and rolls back', async () => {
    putSecret.mockRejectedValue(new ConnectError('host in use', Code.AlreadyExists));
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'secret_conflict' });
    expect(db.rows).toEqual([]);
  });

  it('answers 409 for a taken name, a taken host and the name of a revoked secret', async () => {
    seed(USER, { name: 'github', host: 'other.example.com', status: 'revoked' });
    // The host clash needs a shared agent: a secret that lists none is nobody's (#45 W8).
    seed(USER, { name: 'x', host: 'api.github.com', agent_ids: [AGENT_A] });
    const mine = { ...CREATE, agentIds: [AGENT_A] };
    for (const body of [mine, { ...mine, name: 'fresh' }, { ...mine, host: 'ok.example.com' }]) {
      const res = await call('POST', '/v1/secrets', body);
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await res.json()).toMatchObject({ code: 'secret_conflict' });
    }
    expect(putSecret).not.toHaveBeenCalled();
  });

  it('answers 503 without a UserSecrets client', async () => {
    const bare = await start(undefined);
    const res = await fetch(`http://127.0.0.1:${bare.port}/v1/secrets`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      body: JSON.stringify(CREATE),
    });
    await bare.close();
    expect(res.status).toBe(HTTP_UNAVAILABLE);
  });

  it.each([
    ['missing value', { ...CREATE, value: undefined }],
    ['empty value', { ...CREATE, value: '' }],
    ['bad name', { ...CREATE, name: 'Bad Name' }],
    ['bad host', { ...CREATE, host: 'https://x.example.com:8080' }],
    ['header with bearer', { ...CREATE, header: 'x-key' }],
    ['basic without username', { ...CREATE, scheme: 'basic' }],
    ['extra key', { ...CREATE, extra: 1 }],
    ['not JSON', `{"value":"${FAKE_VALUE}`],
  ])('answers 400 for %s without echoing the value', async (_, body) => {
    const res = await call('POST', '/v1/secrets', body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows).toEqual([]);
  });
});

describe('PUT /v1/secrets/:id/value', () => {
  it('fills a pending request with the row metadata and marks it set', async () => {
    const pending = seed(USER, {
      ...{ name: 'jira', host: 'jira.example.com', scheme: 'basic', username: 'bot' },
    });
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_OK);
    const text = await res.text();
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({ id: pending.id, status: 'set' });
    expect(JSON.parse(text).setAt).not.toBeNull();
    expect(text).not.toContain(FAKE_VALUE);
    expect(putSecret).toHaveBeenCalledWith(
      {
        ...{ userId: USER, name: 'jira', host: 'jira.example.com', scheme: 'basic' },
        header: '',
        username: 'bot',
        value: FAKE_VALUE,
        routes: [{ ...ROUTE_OPEN, handle: 'user.jira' }],
        generation: expect.any(BigInt),
      },
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
    expect(db.rows[0]).toMatchObject({ status: 'set' });
  });

  it('replaces the value of a set secret', async () => {
    const set = seed(USER, { status: 'set', set_at: new Date(0) });
    const res = await call('PUT', `/v1/secrets/${set.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_OK);
    expect(putSecret).toHaveBeenCalledTimes(1);
    expect(db.rows[0]?.set_at?.getTime()).toBeGreaterThan(0);
  });

  it('leaves the row pending when the gateway fails', async () => {
    const pending = seed(USER);
    putSecret.mockRejectedValue(new ConnectError(FAKE_VALUE, Code.Unavailable));
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(db.rows[0]).toMatchObject({ status: 'pending', set_at: null });
  });

  it('answers 409 for a revoked secret and 404 for another user, unknown or malformed id', async () => {
    const revoked = seed(USER, { name: 'r', host: 'r.example.com', status: 'revoked' });
    const theirs = seed(OTHER, { name: 't', host: 't.example.com' });
    const ids = [revoked.id, theirs.id, randomUUID(), 'not-a-uuid'];
    const statuses = await Promise.all(
      ids.map(async (id) => (await call('PUT', `/v1/secrets/${id}/value`, { value: 'x' })).status),
    );
    expect(statuses).toEqual([HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_NOT_FOUND, HTTP_NOT_FOUND]);
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows.find((r) => r.id === theirs.id)).toMatchObject({ status: 'pending' });
  });

  it.each([
    ['missing value', {}],
    ['empty value', { value: '' }],
    ['extra key', { value: FAKE_VALUE, name: 'x' }],
    ['not JSON', FAKE_VALUE],
  ])('answers 400 for %s', async (_, body) => {
    const pending = seed(USER);
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(putSecret).not.toHaveBeenCalled();
  });
});

describe('DELETE /v1/secrets/:id', () => {
  it('removes the value from the gateway and marks the row revoked, idempotently', async () => {
    const set = seed(USER, { name: 'gone', status: 'set' });
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteSecret).toHaveBeenCalledWith(
      { userId: USER, name: 'gone', routes: [], generation: expect.any(BigInt) },
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
    expect(db.rows[0]).toMatchObject({ status: 'revoked' });
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteSecret).toHaveBeenCalledTimes(1);
  });

  it('keeps the row when the gateway fails and answers 404 for another user or unknown id', async () => {
    const set = seed(USER, { status: 'set' });
    const theirs = seed(OTHER, { name: 't', host: 't.example.com', status: 'set' });
    deleteSecret.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_UNAVAILABLE);
    expect(db.rows[0]).toMatchObject({ status: 'set' });
    for (const id of [theirs.id, randomUUID(), 'nope']) {
      expect((await call('DELETE', `/v1/secrets/${id}`)).status).toBe(HTTP_NOT_FOUND);
    }
    expect(db.rows[1]).toMatchObject({ status: 'set' });
  });
});

describe('DELETE /v1/secrets/:id/record', () => {
  it('deletes a revoked row without calling the gateway, then answers 404', async () => {
    const revoked = seed(USER, { name: 'gone', status: 'revoked' });
    const kept = seed(USER, { name: 'kept', host: 'k.example.com', status: 'set' });
    const res = await call('DELETE', `/v1/secrets/${revoked.id}/record`);
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(await res.text()).toBe('');
    expect(db.rows).toEqual([kept]);
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(putSecret).not.toHaveBeenCalled();
    expect((await call('DELETE', `/v1/secrets/${revoked.id}/record`)).status).toBe(HTTP_NOT_FOUND);
  });

  it('answers 409 secret_not_revoked for a set or pending row and keeps it', async () => {
    const set = seed(USER, { name: 's', host: 's.example.com', status: 'set' });
    const pending = seed(USER, { name: 'p', host: 'p.example.com' });
    for (const id of [set.id, pending.id]) {
      const res = await call('DELETE', `/v1/secrets/${id}/record`);
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await res.json()).toMatchObject({ code: 'secret_not_revoked' });
    }
    expect(db.rows).toHaveLength(2);
  });

  it('answers 404 for another user, an unknown or a malformed id', async () => {
    const theirs = seed(OTHER, { name: 't', host: 't.example.com', status: 'revoked' });
    for (const id of [theirs.id, randomUUID(), 'nope']) {
      const res = await call('DELETE', `/v1/secrets/${id}/record`);
      expect(res.status).toBe(HTTP_NOT_FOUND);
      expect(await res.json()).toMatchObject({ code: 'unknown_secret' });
    }
    expect(db.rows).toEqual([theirs]);
  });
});

describe('routing and logging', () => {
  it('serves only the four routes, behind authentication', async () => {
    expect((await call('PATCH', '/v1/secrets', {})).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', `/v1/secrets/${randomUUID()}`)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('POST', '/v1/secrets', CREATE, 'bad')).status).toBe(401);
    expect(putSecret).not.toHaveBeenCalled();
  });

  it('never logs the value, not even when the gateway error carries it', async () => {
    putSecret.mockRejectedValue(new ConnectError(`rejected ${FAKE_VALUE}`, Code.Internal));
    await call('POST', '/v1/secrets', CREATE);
    const pending = seed(USER, { name: 'p', host: 'p.example.com' });
    putSecret.mockRejectedValue(new Error(`socket ${FAKE_VALUE}`));
    await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    await call('POST', '/v1/secrets', `{"value":"${FAKE_VALUE}`);
    expect(putSecret).toHaveBeenCalledTimes(2);
    expect(logLines.join('\n')).not.toContain(FAKE_VALUE);
  });
});
