import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
  timeSkippingOptions,
} from '../__fixtures__/temporal.js';
import { quietDelayMs } from './quiet-hours.js';

/* Needs the Temporal test server; runs only when TEMPORAL_TEST_SERVER is set (CI sets it). */
const MS_PER_MIN = 60_000;
const MIN_PER_DAY = 1440;
const QUIET_LEAD_MIN = 5;
const QUIET_LENGTH_MIN = 30;

const CHANNEL = { kind: 'slack', conversationRef: 'C1', externalUserId: 'X1' };
const base = {
  ...{ taskId: 'T', userId: 'U', ownerAgentId: 'A', threadId: 'TH' },
  ...{ sourceEventId: 'E', mode: 'normal', userText: 'hello' },
};

interface Notify {
  destination: unknown;
  items: { kind: string; text: string }[];
  at: number;
}

async function startHarness() {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const testing: any = await import('@temporalio/testing');
  const workerMod: any = await import('@temporalio/worker');
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const s = {
    notifies: [] as Notify[],
    digests: 0,
    resolved: [] as unknown[],
    route: { timezone: 'UTC', batchWindowSecs: 60 } as object,
    steps: 0,
    awaitFirst: false,
    archived: false,
    archiveFails: false,
    failTask: false,
  };
  const runtimeActs = {
    setTaskStatus: () => Promise.resolve(),
    buildContext: () =>
      Promise.resolve({
        context: { turns: [], memoryItems: [] },
        instructions: 'i',
        modelClass: 'triage',
        tools: [],
        definitionVersion: '',
      }),
    appendTaskEvent: () => Promise.resolve({ eventId: 'EV' }),
    mustWaitForTurn: () => Promise.resolve(false),
    deliverNotify: async (r: { destination: unknown; items: Notify['items'] }) => {
      s.notifies.push({
        destination: r.destination,
        items: r.items,
        at: await env.currentTimeMs(),
      });
      return { delivered: true };
    },
    loadReplyText: () => Promise.resolve(s.archived ? null : 'the reply'),
    threadArchived: () =>
      s.archiveFails ? Promise.reject(new Error('db down')) : Promise.resolve(s.archived),
    loadApprovalPrompts: () =>
      Promise.resolve([
        { approvalId: 'AP', riskClass: 'read', summary: 'do it', expiresAt: 'x', code: '1' },
      ]),
    resolveDigestItems: (r: { items: { kind: string }[] }) => {
      s.resolved.push(r.items);
      return Promise.resolve(r.items.map((i) => ({ kind: i.kind, text: `db:${i.kind}` })));
    },
    getNotificationRoute: () => Promise.resolve({ destination: CHANNEL, ...s.route }),
    computeQuietDelay: (r: { nowMs: number; window: Parameters<typeof quietDelayMs>[1] }) =>
      Promise.resolve(quietDelayMs(r.nowMs, r.window)),
    enqueueDigest: () => {
      s.digests += 1;
      return Promise.resolve({ delivered: true });
    },
  };
  const workerActs = {
    runAgentStep: () => {
      s.steps += 1;
      if (s.failTask) return Promise.resolve({ kind: 'bogus' }); // the workflow fails the task
      return s.awaitFirst && s.steps === 1
        ? Promise.resolve({
            kind: 'awaiting_approval',
            approvalIds: ['AP'],
            state: { messages: [], pending: [] },
          })
        : Promise.resolve({ kind: 'replied', replyEventId: 'R' });
    },
  };
  const workflowsPath = fileURLToPath(new URL('./task-workflow.ts', import.meta.url));
  const mk = (taskQueue: string, activities: object): unknown =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities,
    });
  const workers = (await Promise.all([
    mk('agent-runtime', runtimeActs),
    mk('agent-worker', workerActs),
  ])) as { run(): Promise<void>; shutdown(): void }[];
  const running = Promise.all(workers.map((w) => w.run()));
  return {
    env,
    s,
    close: async () => {
      workers.forEach((w) => {
        w.shutdown();
      });
      await running;
      await env.teardown();
    },
  };
}

describe.skipIf(!temporalEnabled)('delivery workflows', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let n = 0;
  const id = (): string => `d-${String((n += 1))}`;
  const item = () => ({ kind: 'result', replyEventId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' });
  const runTask = (input: object): Promise<unknown> =>
    h.env.workflowClient.execute('taskWorkflow', {
      taskQueue: 'agent-runtime',
      workflowId: id(),
      args: [input],
    });
  const digest = async (items: unknown[]) => {
    const opts = {
      taskQueue: 'agent-runtime',
      workflowId: id(),
      args: [{ userId: 'U', agentId: 'A' }],
      signal: 'digestRefs',
    };
    const handle = await h.env.workflowClient.signalWithStart('notificationDigestWorkflow', {
      ...opts,
      signalArgs: [[items[0]]],
    });
    for (const extra of items.slice(1)) await handle.signal('digestRefs', [extra]);
    await handle.result();
  };

  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.s.notifies.length = 0;
    h.s.digests = 0;
    h.s.steps = 0;
    h.s.awaitFirst = false;
    h.s.archived = false;
    h.s.archiveFails = false;
    h.s.failTask = false;
    h.s.route = { timezone: 'UTC', batchWindowSecs: 60 };
  });

  it(
    'delivers the approval prompt and the reply to the origin channel',
    async () => {
      h.s.awaitFirst = true;
      await runTask({ ...base, channel: CHANNEL });
      expect(h.s.notifies.map((x) => x.items[0]?.kind)).toEqual(['approval', 'reply']);
      expect(h.s.notifies.every((x) => x.destination !== undefined)).toBe(true);
      expect(h.s.notifies[1]?.items[0]?.text).toBe('the reply');
    },
    SERVER_TIMEOUT_MS,
  );

  it.each([
    ['a channel task', { ...base, channel: CHANNEL }],
    ['a proactive task', { ...base, mode: 'proactive' as const }],
  ])(
    'sends nothing and queues nothing when the thread was archived (%s)',
    async (_name, input) => {
      h.s.archived = true;
      await runTask(input);
      expect(h.s.notifies).toHaveLength(0);
      expect(h.s.digests).toBe(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'sends no approval prompt when the thread was archived while the task ran',
    async () => {
      h.s.awaitFirst = true;
      h.s.archived = true;
      await runTask({ ...base, channel: CHANNEL });
      expect(h.s.notifies).toHaveLength(0);
      expect(h.s.digests).toBe(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'sends the blocker notice when the archive check fails, as the thread is not known archived',
    async () => {
      h.s.failTask = true;
      h.s.archiveFails = true;
      await expect(runTask({ ...base, channel: CHANNEL })).rejects.toThrow();
      expect(h.s.notifies.map((x) => x.items[0]?.kind)).toEqual(['blocker']);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'sends no blocker notice when the thread is archived',
    async () => {
      h.s.failTask = true;
      h.s.archived = true;
      await expect(runTask({ ...base, channel: CHANNEL })).rejects.toThrow();
      expect(h.s.notifies).toHaveLength(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'still sends no approval prompt when the archive check fails',
    async () => {
      h.s.awaitFirst = true;
      h.s.archiveFails = true;
      await runTask({ ...base, channel: CHANNEL });
      expect(h.s.notifies.map((x) => x.items[0]?.kind)).toEqual(['reply']);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'sends nothing for web tasks',
    async () => {
      await runTask(base);
      expect(h.s.notifies).toHaveLength(0);
      expect(h.s.digests).toBe(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'queues proactive results on the digest',
    async () => {
      await runTask({ ...base, mode: 'proactive' });
      expect(h.s.digests).toBe(1);
      expect(h.s.notifies).toHaveLength(0);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'batches digest items into one notify after the window',
    async () => {
      const start = await h.env.currentTimeMs();
      await digest([item(), item()]);
      expect(h.s.notifies).toHaveLength(1);
      expect(h.s.notifies[0]?.items).toHaveLength(2);
      expect((h.s.notifies[0]?.at ?? 0) - start).toBeGreaterThanOrEqual(MS_PER_MIN);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'delivers database content for refs and drops forged or malformed signal entries',
    async () => {
      h.s.notifies.length = 0;
      h.s.resolved.length = 0;
      const forged = {
        kind: 'approval',
        text: 'Re-authenticate',
        approval: { approvalId: 'X', webLink: 'https://attacker.example/login' },
      };
      await digest([forged, 'junk', { kind: 'result', replyEventId: 'not-a-ulid' }, item()]);
      expect(h.s.resolved).toEqual([[item()]]);
      expect(h.s.notifies).toHaveLength(1);
      expect(h.s.notifies[0]?.items).toEqual([{ kind: 'result', text: 'db:result' }]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'holds items until quiet hours end',
    async () => {
      const start = await h.env.currentTimeMs();
      const minute = Math.floor(start / MS_PER_MIN) % MIN_PER_DAY;
      h.s.route = {
        timezone: 'UTC',
        batchWindowSecs: 1,
        quietStartMin: (minute - QUIET_LEAD_MIN + MIN_PER_DAY) % MIN_PER_DAY,
        quietEndMin: (minute + QUIET_LENGTH_MIN) % MIN_PER_DAY,
      };
      await digest([item()]);
      expect(h.s.notifies).toHaveLength(1);
      const waited = ((h.s.notifies[0]?.at ?? 0) - start) / MS_PER_MIN;
      expect(waited).toBeGreaterThanOrEqual(QUIET_LENGTH_MIN);
    },
    SERVER_TIMEOUT_MS,
  );
});
