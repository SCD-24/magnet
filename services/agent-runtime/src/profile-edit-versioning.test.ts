import { describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import { createRuntimeActivities } from './activities.js';
import { AGENT, memory, tools, USER } from './activities-fixtures.js';
import { pinnableVersionOf } from './routing-version.js';

const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const TASK_BEFORE = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const TASK_AFTER = '01ARZ3NDEKTSV4RRFFQ69G5FB3';

type Spec = { instructions: string; description: string };

/**
 * A registry stand-in with the contract of `updateAgentProfileTx` (agent-registry
 * `definitions.ts`): a profile edit never changes a stored version, it inserts the next one and
 * makes it active. `getAgent` answers the active version, or the pinned one when asked for it.
 */
function profileRegistry(first: Spec) {
  const versions = new Map<number, Spec>([[1, first]]);
  let active = 1;
  const getAgent = vi.fn(
    ({ definitionVersion }: { definitionVersion?: number; agentId?: string }) => {
      const version = definitionVersion ?? active;
      const spec = versions.get(version);
      if (spec === undefined) return Promise.reject(new Error(`no definition version ${version}`));
      return Promise.resolve({
        ...{ instructions: spec.instructions, modelClass: 'triage', handle: '@agent' },
        definitionVersion: String(version),
      });
    },
  );
  const editProfile = (edit: Partial<Spec>): number => {
    const current = versions.get(active) as Spec;
    active = Math.max(...versions.keys()) + 1;
    versions.set(active, { ...current, ...edit });
    return active;
  };
  return { getAgent, editProfile, versions };
}

/** A pool whose `runtime.task` read answers the version each task was pinned to. */
function poolPinning(pins: Map<string, number>) {
  return fakePool({
    handler: (sql, params) => {
      if (!sql.includes('routine_id FROM runtime.task')) return undefined;
      const pin = pins.get(String(params[0]));
      return pin === undefined ? [] : [{ definition_version: pin, routine_id: null }];
    },
  }).pool;
}

/** Issue #16 P8: "changes apply from its next turn", at the runtime half. */
describe('a profile edit and the tasks around it', () => {
  const setup = async () => {
    const registry = profileRegistry({ instructions: 'v1 instructions', description: 'd1' });
    const pins = new Map<string, number>();
    const deps = { agents: registry };
    // A task is pinned to the active version when it is routed.
    pins.set(TASK_BEFORE, (await pinnableVersionOf(deps, USER, AGENT)) as number);
    const acts = createRuntimeActivities({
      ...{ pool: poolPinning(pins), memory, tools },
      agents: registry,
    });
    const turn = (taskId: string) =>
      acts.buildContext({ userId: USER, agentId: AGENT, threadId: THREAD, taskId });
    const edit = async (change: Partial<Spec>) => {
      registry.editProfile(change);
      pins.set(TASK_AFTER, (await pinnableVersionOf(deps, USER, AGENT)) as number);
    };
    return { registry, pins, turn, edit };
  };

  it('gives the next task the new instructions and a running task keeps its old version', async () => {
    const { turn, edit, pins } = await setup();
    expect((await turn(TASK_BEFORE)).instructions).toBe('v1 instructions');

    await edit({ instructions: 'v2 instructions' });

    expect(pins.get(TASK_AFTER)).toBe(2);
    const next = await turn(TASK_AFTER);
    expect(next.instructions).toBe('v2 instructions');
    expect(next.definitionVersion).toBe('2');
    // The task that was running before the edit resumes with the version it was pinned to.
    const resumed = await turn(TASK_BEFORE);
    expect(resumed.instructions).toBe('v1 instructions');
    expect(resumed.definitionVersion).toBe('1');
  });

  it('versions a description-only edit too: the old version stays readable and unchanged', async () => {
    const { turn, edit, registry } = await setup();
    await edit({ description: 'd2' });

    expect(registry.versions.get(1)).toEqual({
      instructions: 'v1 instructions',
      description: 'd1',
    });
    expect(registry.versions.get(2)).toEqual({
      instructions: 'v1 instructions',
      description: 'd2',
    });
    expect((await turn(TASK_AFTER)).definitionVersion).toBe('2');
    expect((await turn(TASK_BEFORE)).definitionVersion).toBe('1');
  });

  it('asks the registry for the pinned version by number, never for the active one', async () => {
    const { turn, edit, registry } = await setup();
    await edit({ instructions: 'v2 instructions' });
    registry.getAgent.mockClear();

    await turn(TASK_BEFORE);

    expect(registry.getAgent).toHaveBeenCalledWith({
      ...{ userId: USER, agentId: AGENT },
      definitionVersion: 1,
    });
  });

  it('a second edit does not move a task pinned to an earlier version', async () => {
    const { turn, edit } = await setup();
    await edit({ instructions: 'v2 instructions' });
    await edit({ instructions: 'v3 instructions' });

    expect((await turn(TASK_BEFORE)).instructions).toBe('v1 instructions');
    expect((await turn(TASK_AFTER)).instructions).toBe('v3 instructions');
  });
});
