import { SPAWN_SUBAGENT_TOOL_NAME } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeActivityDeps } from './activities.js';
import { buildContextActivity } from './build-context.js';
import type { RoomDelegationFacts } from './room-delegation.js';

const mocks = vi.hoisted(() => ({ room: vi.fn(), facts: vi.fn() }));

vi.mock('./room-routing.js', async (original) => ({
  ...(await original<object>()),
  loadRoom: mocks.room,
}));
vi.mock('./room-delegation.js', async (original) => ({
  ...(await original<object>()),
  roomDelegationFacts: mocks.facts,
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const ROOM = { id: THREAD, leadAgentId: AGENT, archived: false, members: [] };

/** A pool answering every read with no rows. */
const pool = (): pg.Pool => {
  const query = () => Promise.resolve({ rows: [], rowCount: 0 });
  return { connect: () => Promise.resolve({ query, release: () => undefined }) } as never;
};

/** One buildContext for TASK; the tool names offered. */
async function offered(over: { spawnDisabled?: boolean; limits?: boolean } = {}) {
  const deps: RuntimeActivityDeps = {
    pool: pool(),
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
    agents: {
      getAgent: vi.fn().mockResolvedValue({
        ...{ instructions: 'i', modelClass: 'm', tools: [] },
        ...(over.spawnDisabled === true ? { spawnDisabled: true } : {}),
      }),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      resolveHandle: vi.fn(),
    },
    ...(over.limits === false
      ? {}
      : { subAgentLimits: { maxConcurrent: 20, maxDepth: 3, maxTotal: 50 } }),
  };
  const out = await buildContextActivity(
    deps,
    true,
  )({ userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK });
  return out.tools.map((t) => t.modelName);
}

const place = (facts: RoomDelegationFacts) => mocks.facts.mockResolvedValue(facts);

beforeEach(() => {
  mocks.room.mockReset().mockResolvedValue(undefined);
  mocks.facts.mockReset().mockResolvedValue({ room: undefined, parentInRoom: false });
});

describe('buildContext spawn_subagent in rooms', () => {
  it('offers it to a room task', async () => {
    mocks.room.mockResolvedValue(ROOM);
    place({ room: ROOM, parentInRoom: false });
    expect(await offered()).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('offers it to a task delegated out of a room', async () => {
    place({ room: undefined, parentInRoom: true });
    expect(await offered()).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('still withholds it with spawnDisabled and without limits, in a room too', async () => {
    mocks.room.mockResolvedValue(ROOM);
    place({ room: ROOM, parentInRoom: false });
    expect(await offered({ spawnDisabled: true })).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(await offered({ limits: false })).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });
});
