import { Code } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER_A,
  UNAVAILABLE,
  agentJson,
  baseUrl,
  getAgent,
  installHarness,
  reject,
  result,
  setAgentModel,
  start,
  updateAgentProfile,
} from './agent-model-harness.js';

const TITLE_MAX = 80;
const INSTRUCTIONS_MAX = 32768;

installHarness();

const patch = (
  raw: string,
  id = AGENT,
  auth = 'Bearer good-a',
  origin = baseUrl(),
): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}`, {
    method: 'PATCH',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: raw,
  });
const patchJson = (b: unknown, id = AGENT): Promise<Response> => patch(JSON.stringify(b), id);

describe('PATCH /v1/agents/:id success', () => {
  it('sends only the given fields and returns the agent', async () => {
    updateAgentProfile.mockResolvedValue({});
    const res = await patchJson({ expected_version: 3, title: 'New' });
    expect(await result(res)).toEqual([200, agentJson]);
    expect(updateAgentProfile).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      expectedVersion: 3,
      name: 'New',
    });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT });
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('forwards an empty description to clear it', async () => {
    updateAgentProfile.mockResolvedValue({});
    const res = await patchJson({ expected_version: 3, description: '' });
    expect(res.status).toBe(200);
    expect(updateAgentProfile).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      expectedVersion: 3,
      description: '',
    });
  });

  it('forwards all three fields', async () => {
    updateAgentProfile.mockResolvedValue({});
    await patchJson({ expected_version: 3, title: 't', description: 'd', instructions: 'i' });
    expect(updateAgentProfile).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      expectedVersion: 3,
      name: 't',
      description: 'd',
      instructions: 'i',
    });
  });

  it('accepts limit-length title and instructions', async () => {
    updateAgentProfile.mockResolvedValue({});
    const res = await patchJson({
      expected_version: 3,
      title: 't'.repeat(TITLE_MAX),
      instructions: 'i'.repeat(INSTRUCTIONS_MAX),
    });
    expect(res.status).toBe(200);
  });
});

describe('PATCH /v1/agents/:id validation', () => {
  it('rejects invalid bodies without calling the registry', async () => {
    const bads = [
      JSON.stringify({ expected_version: 3 }),
      JSON.stringify({ title: 'x' }),
      JSON.stringify({ expected_version: 0, title: 'x' }),
      JSON.stringify({ expected_version: 2147483648, title: 'x' }),
      JSON.stringify({ expected_version: 3, title: '' }),
      JSON.stringify({ expected_version: 3, title: 't'.repeat(TITLE_MAX + 1) }),
      JSON.stringify({ expected_version: 3, instructions: '' }),
      JSON.stringify({ expected_version: 3, instructions: 'i'.repeat(INSTRUCTIONS_MAX + 1) }),
      JSON.stringify({ expected_version: 3, title: 'x', model_id: 'm' }),
      'not json',
    ];
    for (const b of bads) {
      const [status, json] = await result(await patch(b));
      expect(status).toBe(400);
      expect(json).toEqual({ code: 'invalid_body', message: expect.any(String) });
    }
    expect(updateAgentProfile).not.toHaveBeenCalled();
  });

  it('names the offending fields', async () => {
    const res = await patchJson({ expected_version: 3, title: '' });
    expect(await result(res)).toEqual([
      400,
      { code: 'invalid_body', message: 'invalid fields: title' },
    ]);
  });

  it('rejects a non-ULID id', async () => {
    expect(await result(await patchJson({ expected_version: 3, title: 'x' }, 'nope'))).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
  });

  it('rejects an oversized body', async () => {
    const res = await patchJson({ expected_version: 3, instructions: 'x'.repeat(300_000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
    expect(updateAgentProfile).not.toHaveBeenCalled();
  });
});

describe('PATCH /v1/agents/:id registry errors', () => {
  const ok = { expected_version: 3, title: 'New' };

  it('maps simple codes', async () => {
    const cases: [Code, number, string][] = [
      [Code.InvalidArgument, 400, 'invalid_argument'],
      [Code.PermissionDenied, 403, 'forbidden'],
      [Code.NotFound, 404, 'not_found'],
    ];
    for (const [code, status, name] of cases) {
      updateAgentProfile.mockImplementationOnce(() => reject(code, 'boom'));
      expect(await result(await patchJson(ok))).toEqual([status, { code: name, message: 'boom' }]);
    }
    updateAgentProfile.mockImplementationOnce(() => reject(Code.Unavailable, 'boom'));
    const down = await patchJson(ok);
    expect(down.headers.get('retry-after')).toBe('5');
    expect(await result(down)).toEqual([503, UNAVAILABLE]);
  });

  it('answers 409 with the current agent on a stale save', async () => {
    updateAgentProfile.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    expect(await result(await patchJson(ok))).toEqual([
      409,
      { code: 'version_conflict', message: 'version_conflict', agent: agentJson },
    ]);
  });

  it('answers 502 agent_read_failed when the read-back fails after a committed save', async () => {
    updateAgentProfile.mockResolvedValueOnce({});
    getAgent.mockImplementationOnce(() => reject(Code.Internal));
    expect(await result(await patchJson(ok))).toEqual([
      502,
      {
        code: 'agent_read_failed',
        message: 'profile saved; re-read the agent with GET /v1/agents/:id',
      },
    ]);
  });
});

describe('PATCH /v1/agents/:id access', () => {
  it('answers 503 without a client', async () => {
    const s = await start(false);
    try {
      const res = await patch(
        JSON.stringify({ expected_version: 3, title: 'x' }),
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
    const res = await patch(
      JSON.stringify({ expected_version: 3, title: 'x' }),
      AGENT,
      'Bearer evil',
    );
    expect(res.status).toBe(401);
    expect(updateAgentProfile).not.toHaveBeenCalled();
  });
});
