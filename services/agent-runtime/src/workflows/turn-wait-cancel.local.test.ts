import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_TIMEOUT_MS, localServerEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

type Started = Awaited<ReturnType<Harness['start']>>;
interface HistoryEvent {
  eventType?: unknown;
  workflowTaskFailedEventAttributes?: { cause?: unknown; failure?: { message?: string } };
}

const RUNS = Number(process.env['TEMPORAL_LOCAL_RACE_RUNS'] ?? '20');
const ENDS_WITHIN_MS = 60_000;
const CANCEL_TO_RESULT_GAPS_MS = [
  0, 0, 1, -1, 2, -2, 3, -3, 5, -5, 8, -8, 12, -12, 20, -20, 0, 1, -1, 0,
];

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function signalled(): { reached: Promise<void>; reach: () => void } {
  let reach = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { reached, reach };
}

async function outcome(h: Harness, handle: Started) {
  const error = await handle.result().then(
    () => undefined,
    (e: unknown) => e,
  );
  const { status } = await handle.describe();
  return {
    status: status.name,
    error: (error as { cause?: { name?: string } } | undefined)?.cause?.name,
    calls: h.calls.filter((c) => c.startsWith('status:failed') || c.startsWith('event:')),
  };
}

async function raceOnce(h: Harness, gapMs: number) {
  const inCheck = signalled();
  const release = signalled();
  h.calls.length = 0;
  h.turn.impl = () => {
    inCheck.reach();
    return release.reached.then(() => true);
  };
  const handle = await h.start();
  await inCheck.reached;
  if (gapMs < 0) {
    release.reach();
    await pause(-gapMs);
  }
  const cancelled = handle.cancel();
  if (gapMs > 0) {
    await pause(gapMs);
  }
  release.reach();
  await cancelled;
  const ended = await Promise.race([
    outcome(h, handle),
    pause(ENDS_WITHIN_MS).then(() => 'timeout' as const),
  ]);
  const history = ((await handle.fetchHistory()) as { events?: HistoryEvent[] }).events ?? [];
  const taskFailures = history
    .map((e) => e.workflowTaskFailedEventAttributes)
    .filter((a) => a !== undefined && a !== null);
  return { ended, taskFailures, handle };
}

describe.skipIf(!localServerEnabled)('taskWorkflow cancel during a turn check, real server', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ server: 'local' });
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);

  it(
    'ends a task cancelled while the turn check completes, as one cancelled during its first step',
    async () => {
      const first = signalled();
      const hold = signalled();
      h.step.impl = () => {
        first.reach();
        return hold.reached.then(() => ({ kind: 'replied', replyEventId: 'R' }));
      };
      h.calls.length = 0;
      h.turn.impl = () => Promise.resolve(false);
      const early = await h.start();
      await first.reached;
      await early.cancel();
      const baseline = await outcome(h, early);
      hold.reach();
      expect(baseline).toMatchObject({ status: 'CANCELLED', error: 'CancelledFailure' });

      const stuck: string[] = [];
      const failures: string[] = [];
      for (let i = 0; i < RUNS; i += 1) {
        const gap = CANCEL_TO_RESULT_GAPS_MS[i % CANCEL_TO_RESULT_GAPS_MS.length] ?? 0;
        const { ended, taskFailures } = await raceOnce(h, gap);
        for (const f of taskFailures) {
          failures.push(`${String(f.cause)}: ${f.failure?.message ?? ''}`);
        }
        if (ended === 'timeout') {
          stuck.push(`run ${i} (gap ${gap} ms)`);
          continue;
        }
        expect(ended, `run ${i}, gap ${gap} ms`).toEqual(baseline);
        expect(h.calls).not.toContain('buildContext');
      }
      if (failures.length > 0) {
        console.info(`turn-wait cancel race: ${failures.length} workflow task failure(s)`, [
          ...new Set(failures),
        ]);
      }
      expect(stuck, 'workflows still open after the bound').toEqual([]);
    },
    SERVER_TIMEOUT_MS + RUNS * (ENDS_WITHIN_MS + 5_000),
  );
});
