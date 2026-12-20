import { errorCode, reconcileTasks } from './task-reconcile.js';
import type { ReconcileDeps, TaskReconcileResult } from './task-reconcile.js';
import { DEFAULT_RECONCILE_SETTINGS } from './task-reconcile-config.js';

const MS_PER_MINUTE = 60_000;

const PASS_LOCK = "SELECT pg_try_advisory_lock(hashtextextended('task-reconcile', 0)) AS got";
const PASS_UNLOCK = "SELECT pg_advisory_unlock(hashtextextended('task-reconcile', 0))";

export interface TaskReconcileSkipped {
  skipped: true;
}

export interface TaskReconcileTimer {
  start(): void;
  stop(): void;
  run(): Promise<TaskReconcileResult | TaskReconcileSkipped | undefined>;
}

async function lockedPass(
  deps: ReconcileDeps,
  after: string | null,
): Promise<TaskReconcileResult | TaskReconcileSkipped> {
  const holder = await deps.pool.connect();
  let broken = false;
  try {
    const lock = await holder.query<{ got: boolean }>(PASS_LOCK);
    if (lock.rows[0]?.got !== true) return { skipped: true };
    try {
      return await reconcileTasks(deps, after);
    } finally {
      await holder.query(PASS_UNLOCK).catch(() => {
        broken = true;
      });
    }
  } finally {
    holder.release(broken);
  }
}

async function safePass(
  deps: ReconcileDeps,
  after: string | null,
): Promise<TaskReconcileResult | TaskReconcileSkipped | undefined> {
  try {
    const result = await lockedPass(deps, after);
    if ('skipped' in result || result.examined === 0) return result;
    const mode = (deps.settings ?? DEFAULT_RECONCILE_SETTINGS).mode;
    deps.logger.info(
      { event: 'task_reconcile.pass', mode, ...result },
      'reconciled unfinished tasks',
    );
    return result;
  } catch (error) {
    deps.logger.error(
      { event: 'task_reconcile.failed', code: errorCode(error) },
      'task reconcile failed',
    );
    return undefined;
  }
}

type PassResult = TaskReconcileResult | TaskReconcileSkipped | undefined;

function passRunner(deps: ReconcileDeps): () => Promise<PassResult> {
  let running: Promise<PassResult> | undefined;
  let cursor: string | null = null;
  const resume = (result: PassResult): PassResult => {
    if (result !== undefined && !('skipped' in result)) cursor = result.next;
    return result;
  };
  return () => {
    running ??= safePass(deps, cursor)
      .then(resume)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
}

export function createTaskReconcileTimer(deps: ReconcileDeps): TaskReconcileTimer {
  const settings = deps.settings ?? DEFAULT_RECONCILE_SETTINGS;
  let timer: ReturnType<typeof setInterval> | undefined;
  const run = passRunner(deps);
  return {
    run,
    start() {
      if (timer !== undefined || settings.mode === 'off') return;
      void run();
      timer = setInterval(() => void run(), settings.intervalMinutes * MS_PER_MINUTE);
      timer.unref();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}

export function startTaskReconcile(deps: ReconcileDeps): TaskReconcileTimer {
  const reconcile = createTaskReconcileTimer(deps);
  reconcile.start();
  return reconcile;
}
