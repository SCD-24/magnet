import { Code } from '@connectrpc/connect';
import { ArchiveAgentConflictBody, ArchiveDefaultAgentBody } from '@magnet/api-contract';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER_A,
  UNAVAILABLE,
  agentJson,
  archiveAgent,
  baseUrl,
  getAgent,
  installHarness,
  reject,
  registryAgent,
  result,
  start,
} from './agent-model-harness.js';

installHarness();

const del = (
  query = '?expected_version=3',
  id = AGENT,
  auth = 'Bearer good-a',
  origin = baseUrl(),
): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}${query}`, {
    method: 'DELETE',
    headers: { authorization: auth },
  });

describe('DELETE /v1/agents/:id success', () => {
  it('archives and answers 204 with no body', async () => {
    archiveAgent.mockResolvedValue({});
    const res = await del();
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(archiveAgent).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      expectedVersion: 3,
    });
  });

  it('is idempotent: a repeated DELETE answers 204 again', async () => {
    archiveAgent.mockResolvedValue({});
    expect((await del()).status).toBe(204);
    expect((await del()).status).toBe(204);
    expect(archiveAgent).toHaveBeenCalledTimes(2);
  });
});

describe('DELETE /v1/agents/:id validation', () => {
  it('rejects a bad expected_version without calling the registry', async () => {
    const queries = [
      '',
      '?expected_version=',
      '?expected_version=0',
      '?expected_version=-1',
      '?expected_version=1.5',
      '?expected_version=abc',
      '?expected_version=2147483648',
    ];
    for (const q of queries) {
      expect(await result(await del(q))).toEqual([
        400,
        { code: 'invalid_query', message: 'expected_version must be a positive integer' },
      ]);
    }
    expect(archiveAgent).not.toHaveBeenCalled();
  });

  it('rejects a non-ULID id', async () => {
    expect(await result(await del('?expected_version=3', 'nope'))).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
    expect(archiveAgent).not.toHaveBeenCalled();
  });
});

describe('DELETE /v1/agents/:id registry errors', () => {
  it('answers 404 for an unknown agent or another tenant (registry NotFound)', async () => {
    archiveAgent.mockImplementationOnce(() => reject(Code.NotFound, 'agent not found'));
    expect(await result(await del())).toEqual([
      404,
      { code: 'not_found', message: 'agent not found' },
    ]);
  });

  it('answers 409 version_conflict carrying the current agent', async () => {
    archiveAgent.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    const [status, body] = await result(await del());
    expect(status).toBe(409);
    expect(body).toEqual({
      code: 'version_conflict',
      message: 'version_conflict',
      agent: agentJson,
    });
    expect(ArchiveAgentConflictBody.safeParse(body).success).toBe(true);
    expect(getAgent).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      includeArchived: true,
    });
  });

  it('answers 409 default_agent for the default agent', async () => {
    archiveAgent.mockImplementationOnce(() => reject(Code.FailedPrecondition, 'default_agent'));
    const [status, body] = await result(await del());
    expect(status).toBe(409);
    expect(body).toEqual({
      code: 'default_agent',
      message: 'the default agent cannot be archived',
    });
    expect(ArchiveDefaultAgentBody.safeParse(body).success).toBe(true);
  });

  it('answers 503 with Retry-After when the registry is down', async () => {
    archiveAgent.mockImplementationOnce(() => reject(Code.Unavailable, 'boom'));
    const res = await del();
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await result(res)).toEqual([503, UNAVAILABLE]);
  });

  it('answers 503 when the stale-version read-back fails', async () => {
    archiveAgent.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    getAgent.mockImplementationOnce(() => reject(Code.Unavailable));
    expect((await del()).status).toBe(503);
  });
});

describe('DELETE /v1/agents/:id access', () => {
  it('answers 503 agent_admin_unavailable without a client', async () => {
    const s = await start(false);
    try {
      const res = await del(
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
    const res = await del('?expected_version=3', AGENT, 'Bearer evil');
    expect(res.status).toBe(401);
    expect(archiveAgent).not.toHaveBeenCalled();
  });
});

describe('an archived agent stays readable', () => {
  it('GET /v1/agents/:id asks the registry for archived agents and shows status archived', async () => {
    getAgent.mockResolvedValueOnce({ ...registryAgent, status: 'archived' });
    const res = await fetch(`${baseUrl()}/v1/agents/${AGENT}`, {
      headers: { authorization: 'Bearer good-a' },
    });
    const [status, body] = await result(res);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: AGENT, status: 'archived' });
    expect(getAgent).toHaveBeenLastCalledWith({
      userId: USER_A,
      agentId: AGENT,
      includeArchived: true,
    });
  });
});
