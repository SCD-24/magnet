import { Code } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER_A,
  agentJson,
  baseUrl,
  getAgent,
  installHarness,
  reject,
  result,
  start,
  unarchiveAgent,
} from './agent-model-harness.js';

installHarness();

const post = (
  query = '?expected_version=3',
  id = AGENT,
  auth = 'Bearer good-a',
  origin = baseUrl(),
): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}:unarchive${query}`, {
    method: 'POST',
    headers: { authorization: auth },
  });

describe('POST /v1/agents/:id:unarchive success', () => {
  it('restores the agent and answers 200 with the agent', async () => {
    unarchiveAgent.mockResolvedValue({});
    expect(await result(await post())).toEqual([200, agentJson]);
    expect(unarchiveAgent).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      expectedVersion: 3,
    });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT });
  });

  it('is idempotent: a repeated POST answers 200 again', async () => {
    unarchiveAgent.mockResolvedValue({});
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect(unarchiveAgent).toHaveBeenCalledTimes(2);
  });

  it('answers 502 agent_read_failed when the read-back fails after the restore', async () => {
    unarchiveAgent.mockResolvedValue({});
    getAgent.mockImplementationOnce(() => reject(Code.Unavailable));
    const [status, body] = await result(await post());
    expect(status).toBe(502);
    expect(body).toMatchObject({ code: 'agent_read_failed' });
  });
});

describe('POST /v1/agents/:id:unarchive validation', () => {
  it('rejects a bad expected_version without calling the registry', async () => {
    for (const q of ['', '?expected_version=0', '?expected_version=abc']) {
      expect(await result(await post(q))).toEqual([
        400,
        { code: 'invalid_query', message: 'expected_version must be a positive integer' },
      ]);
    }
    expect(unarchiveAgent).not.toHaveBeenCalled();
  });

  it('rejects a non-ULID id', async () => {
    expect(await result(await post('?expected_version=3', 'nope'))).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
    expect(unarchiveAgent).not.toHaveBeenCalled();
  });
});

describe('POST /v1/agents/:id:unarchive registry errors', () => {
  it('answers 404 for an unknown agent or another tenant (registry NotFound)', async () => {
    unarchiveAgent.mockImplementationOnce(() => reject(Code.NotFound, 'agent not found'));
    expect(await result(await post())).toEqual([
      404,
      { code: 'not_found', message: 'agent not found' },
    ]);
  });

  it('answers 409 version_conflict carrying the current agent', async () => {
    unarchiveAgent.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    expect(await result(await post())).toEqual([
      409,
      { code: 'version_conflict', message: 'version_conflict', agent: agentJson },
    ]);
    expect(getAgent).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      includeArchived: true,
    });
  });

  it('answers 503 with Retry-After when the registry is down', async () => {
    unarchiveAgent.mockImplementationOnce(() => reject(Code.Unavailable, 'boom'));
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
  });
});

describe('POST /v1/agents/:id:unarchive access', () => {
  it('answers 503 agent_admin_unavailable without a client', async () => {
    const s = await start(false);
    try {
      const res = await post(
        '?expected_version=3',
        AGENT,
        'Bearer good-a',
        `http://127.0.0.1:${s.port}`,
      );
      expect(await result(res)).toEqual([
        503,
        { code: 'agent_admin_unavailable', message: 'agent admin unavailable' },
      ]);
    } finally {
      await s.close();
    }
  });

  it('answers 401 when unauthenticated', async () => {
    expect((await post('?expected_version=3', AGENT, 'Bearer evil')).status).toBe(401);
    expect(unarchiveAgent).not.toHaveBeenCalled();
  });
});
