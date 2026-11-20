import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { DeleteOwnComputerReason } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { deleteAgentPermanently } from './agent-delete.js';
import type { AgentDeleteDeps } from './agent-delete.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

interface Sent {
  status: number;
  body: string;
}

function fakeRes(): { res: ServerResponse; sent: Sent } {
  const sent: Sent = { status: 0, body: '' };
  const res = {
    writeHead(status: number) {
      sent.status = status;
      return res;
    },
    setHeader() {
      return res;
    },
    end(body?: string) {
      sent.body = body ?? '';
      return res;
    },
  } as unknown as ServerResponse;
  return { res, sent };
}

function setup(
  over: {
    status?: string;
    memories?: string[][];
    purge?: () => Promise<unknown>;
    computerDelete?: () => Promise<unknown>;
    computerVmsAvailable?: boolean;
    noComputer?: boolean;
    noKnowledge?: boolean;
    pins?: () => Promise<unknown>;
  } = {},
) {
  const sql: string[] = [];
  const client = {
    query: (text: string) => {
      sql.push(text);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: () => undefined,
  };
  const pages = [...(over.memories ?? [])];
  const calls: string[] = [];
  const computer = {
    deleteOwnComputer: vi.fn(() => {
      calls.push('deleteOwnComputer');
      return (over.computerDelete ?? (() => Promise.resolve({ vmId: 'vm1', deleted: true })))();
    }),
  };
  const deps = {
    computerVmsAvailable: over.computerVmsAvailable,
    computer: over.noComputer === true ? undefined : computer,
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    agents: {},
    agentAdmin: {
      getAgent: vi.fn(() => {
        calls.push('getAgent');
        return Promise.resolve({ status: over.status ?? 'archived' });
      }),
      purgeAgent: vi.fn(() => {
        calls.push('purgeAgent');
        return (over.purge ?? (() => Promise.resolve({})))();
      }),
    },
    knowledgeAdmin:
      over.noKnowledge === true
        ? undefined
        : {
            deleteAgentPins: vi.fn(() => {
              calls.push('deleteAgentPins');
              return (over.pins ?? (() => Promise.resolve({})))();
            }),
          },
    memoryAdmin: {
      listMemories: vi.fn(() => {
        const ids = pages.shift() ?? [];
        return Promise.resolve({ items: ids.map((id) => ({ id })), nextPageToken: '' });
      }),
      deleteMemory: vi.fn(() => {
        calls.push('deleteMemory');
        return Promise.resolve({});
      }),
    },
  };
  return { deps: deps as unknown as AgentDeleteDeps, mocks: { ...deps, computer }, sql, calls };
}

describe('deleteAgentPermanently', () => {
  it('clears memories, routines and room links, then purges and answers 204', async () => {
    const t = setup({ memories: [['m1', 'm2'], ['m3']], noKnowledge: true });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(204);
    expect(t.calls).toEqual([
      'getAgent',
      'deleteOwnComputer',
      'deleteMemory',
      'deleteMemory',
      'deleteMemory',
      'purgeAgent',
    ]);
    expect(t.sql.join('\n')).toMatch(/DELETE FROM scheduling\.routine/);
    expect(t.sql.join('\n')).toMatch(/SET version = version \+ 1, lead_agent_id = \(/);
    expect(t.sql.join('\n')).toMatch(/DELETE FROM runtime\.room_member/);
    const arg = t.mocks.agentAdmin.purgeAgent.mock.calls[0] as unknown as [{ eventId: string }];
    expect(arg[0].eventId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  });

  it('refuses an agent that is not archived without deleting anything', async () => {
    const t = setup({ status: 'active' });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(409);
    expect(sent.body).toContain('not_archived');
    expect(t.calls).toEqual(['getAgent']);
    expect(t.sql.join('')).not.toMatch(/DELETE/);
  });

  it('answers 404 for an unknown or another user’s agent', async () => {
    const t = setup();
    t.mocks.agentAdmin.getAgent.mockRejectedValueOnce(new ConnectError('x', Code.NotFound));
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(404);
    expect(t.calls).toEqual([]);
  });

  it('answers 404 when the registry says it was already purged', async () => {
    const t = setup({ purge: () => Promise.reject(new ConnectError('x', Code.NotFound)) });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(404);
  });

  it('maps a registry not_archived race to 409', async () => {
    const t = setup({
      purge: () => Promise.reject(new ConnectError('not_archived', Code.FailedPrecondition)),
    });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(409);
  });

  it('rejects a malformed id and a missing registry client', async () => {
    const t = setup();
    const bad = fakeRes();
    await deleteAgentPermanently(t.deps, USER, 'nope', bad.res);
    expect(bad.sent.status).toBe(400);
    const none = fakeRes();
    await deleteAgentPermanently({ ...t.deps, agentAdmin: undefined }, USER, AGENT, none.res);
    expect(none.sent.status).toBe(503);
  });

  it('does not purge when clearing memories fails, so a retry can finish', async () => {
    const t = setup({ memories: [['m1']] });
    t.mocks.memoryAdmin.deleteMemory.mockRejectedValueOnce(new ConnectError('x', Code.Unavailable));
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(503);
    expect(t.calls).not.toContain('purgeAgent');
  });

  it('deletes the agent’s own computer with reason AGENT_DELETED for the owner', async () => {
    const t = setup();
    const { res } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(t.mocks.computer.deleteOwnComputer).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
      reason: DeleteOwnComputerReason.AGENT_DELETED,
    });
  });

  it('answers 503 and purges nothing when the computer runtime is UNAVAILABLE', async () => {
    const t = setup({
      memories: [['m1']],
      computerDelete: () => Promise.reject(new ConnectError('vm_busy', Code.Unavailable)),
    });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(503);
    expect(t.calls).toEqual(['getAgent', 'deleteOwnComputer']);
    expect(t.sql).toEqual([]);
  });

  it('fails and purges nothing on a generic computer runtime error', async () => {
    const t = setup({ computerDelete: () => Promise.reject(new Error('boom')) });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(503);
    expect(t.calls).not.toContain('purgeAgent');
    expect(t.calls).not.toContain('deleteMemory');
    expect(t.sql).toEqual([]);
  });

  it('purges when the agent had no VM (deleted=false)', async () => {
    const t = setup({ computerDelete: () => Promise.resolve({ vmId: '', deleted: false }) });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(204);
    expect(t.calls).toContain('purgeAgent');
  });

  it('calls the computer delete even when computerVmsAvailable is false', async () => {
    const t = setup({ computerVmsAvailable: false });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(204);
    expect(t.mocks.computer.deleteOwnComputer).toHaveBeenCalledTimes(1);
    expect(t.calls).toContain('purgeAgent');
  });

  it('skips the computer delete only when no computer client is configured, and still purges', async () => {
    const t = setup({ noComputer: true });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(204);
    expect(t.calls).not.toContain('deleteOwnComputer');
    expect(t.calls).toContain('purgeAgent');
  });
});

describe('deleteAgentPermanently pins', () => {
  it('removes the pins after the memories and before the purge', async () => {
    const t = setup({ memories: [['m1']] });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(204);
    expect(t.calls).toEqual([
      'getAgent',
      'deleteOwnComputer',
      'deleteMemory',
      'deleteAgentPins',
      'purgeAgent',
    ]);
    expect(t.mocks.knowledgeAdmin?.deleteAgentPins).toHaveBeenCalledWith({
      userId: USER,
      agentId: AGENT,
    });
  });

  it('completes when memory-engine has no pins service (Unimplemented)', async () => {
    const t = setup({ pins: () => Promise.reject(new ConnectError('x', Code.Unimplemented)) });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(204);
    expect(t.calls).toContain('purgeAgent');
  });

  it('stops with agent_cleanup_failed and purges nothing when removing the pins fails', async () => {
    const t = setup({ pins: () => Promise.reject(new ConnectError('x', Code.Unavailable)) });
    const { res, sent } = fakeRes();
    await deleteAgentPermanently(t.deps, USER, AGENT, res);
    expect(sent.status).toBe(503);
    expect(sent.body).toContain('agent_cleanup_failed');
    expect(t.calls).not.toContain('purgeAgent');
  });
});
