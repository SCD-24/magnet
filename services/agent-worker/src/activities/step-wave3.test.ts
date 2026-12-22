import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { memoryCheckpoint, memoryResultStore } from './checkpoint.js';
import type { ResultStore } from './checkpoint.js';
import { TASK_CONTEXT_OPEN } from './prompt-parts.js';
import { withIntents } from './step-checkpoint.js';
import { base, harness, textRes } from './step-harness.js';
import { emptyUsage, toStepUsage } from './usage.js';

const routinesTool: AgentTool = {
  modelName: 'routines_list',
  toolRef: 'routines@1:list',
  toolId: 'routines',
  version: 1,
  action: 'list',
  description: 'lists routines',
  inputSchema: { type: 'object' },
  destination: 'internal:routines',
  credentialHandle: '',
};

function spyStore(): { store: ResultStore; gets: number[]; removes: number[] } {
  const backing = memoryResultStore();
  const gets: number[] = [];
  const removes: number[] = [];
  const store: ResultStore = {
    refOf: (key) => backing.refOf(key),
    put: (key, content) => backing.put(key, content),
    get: (ref) => {
      gets.push(1);
      return backing.get(ref);
    },
    remove: (ref) => {
      removes.push(1);
      return backing.remove(ref);
    },
  };
  return { store, gets, removes };
}

describe('wave 3 worker speed optimizations', () => {
  it('skips S3 intent GET and DELETE on attempt 1 when no intents are saved, and thaws on attempt 2', async () => {
    const { store, gets, removes } = spyStore();
    const cp = memoryCheckpoint(`${base.taskId}:0`, { store });
    const h = harness([textRes('quick reply')], [], undefined, {
      checkpoint: () => cp,
      resultStore: store,
      attempt: () => 1,
    });
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(gets).toHaveLength(0);
    expect(removes).toHaveLength(0);

    const retry = harness([textRes('retried')], [], undefined, {
      checkpoint: () => cp,
      resultStore: store,
      attempt: () => 2,
    });
    expect((await retry.acts.runAgentStep(base)).kind).toBe('replied');
    expect(gets).toHaveLength(1);
  });

  it('skips loadAgentRoutines on non-legacy resumes but keeps loading on legacy resumes', async () => {
    const routineQueries = (h: ReturnType<typeof harness>) =>
      h.queries.filter((q) => q.sql.includes('agent_worker_routines')).length;
    const withTool: RunAgentStepInput = { ...base, tools: [routinesTool] };
    const modernResume: RunAgentStepInput = {
      ...withTool,
      resume: {
        messages: [{ role: 'user', blocks: [{ type: 'text', text: `${TASK_CONTEXT_OPEN}\nhi` }] }],
        pending: [],
      },
    };
    const h1 = harness([textRes('done')], []);
    await h1.acts.runAgentStep(modernResume);
    expect(routineQueries(h1)).toBe(0);

    const legacyResume: RunAgentStepInput = {
      ...withTool,
      resume: {
        messages: [{ role: 'user', blocks: [{ type: 'text', text: 'plain old message' }] }],
        pending: [],
      },
    };
    const h2 = harness([textRes('done')], []);
    await h2.acts.runAgentStep(legacyResume);
    expect(routineQueries(h2)).toBe(1);
  });

  it('cleans up prior round intents on retry after restoring rounds and removes corrupt intents', async () => {
    const { store } = spyStore();
    const key = `${base.taskId}:0`;
    const cp = memoryCheckpoint(key, { store });
    const usage = toStepUsage(emptyUsage());
    await cp.save({ roundIndex: 0, assistant: [], results: [] }, usage);
    await store.put(
      `${key}/intent/0`,
      JSON.stringify({ roundIndex: 0, round: 1, assistant: [], usage }),
    );
    await store.put(`${key}/intent/1`, '{not-json');

    const progress = withIntents(cp, store, key);
    const restored = await progress.load();
    expect(restored?.rounds).toHaveLength(1);
    expect(await progress.loadIntent(1)).toBeUndefined();
    await progress.discard();

    expect(await store.get(store.refOf(`${key}/intent/0`)!)).toBeUndefined();
    expect(await store.get(store.refOf(`${key}/intent/1`)!)).toBeUndefined();
  });
});
