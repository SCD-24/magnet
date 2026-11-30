import { originEntrySchema, originField, stepUsageSchema } from '@magnet/runtime-contracts';
import { RETRY_REASONS, UPSTREAM_STATUS_MAX, UPSTREAM_STATUS_MIN } from '@magnet/runtime-contracts';
import type { ModelBlock, StepUsage } from '@magnet/runtime-contracts';
import { Context } from '@temporalio/activity';
import { z } from 'zod';
import { detachImages } from './detach-images.js';
import { fitHeartbeat } from './heartbeat-fit.js';
import { memoryResultStore, unavailableResultStore, type ResultStore } from './result-store.js';
import type { ToolResultBlock } from './tools.js';

export {
  CHECKPOINT_OBJECT_PREFIX,
  memoryResultStore,
  sharedFilesResultStore,
  unavailableResultStore,
} from './result-store.js';
export type { ResultStore } from './result-store.js';

const BYTES_PER_KIB = 1024;
const INLINE_LIMIT_KIB = 16;
/** A tool result larger than this many bytes is stored by reference, not inside the heartbeat. */
export const CHECKPOINT_INLINE_LIMIT_BYTES = INLINE_LIMIT_KIB * BYTES_PER_KIB;
/** How often a running step heartbeats so a lost worker is noticed before the activity times out. */
export const KEEP_ALIVE_INTERVAL_MS = 10_000;
const FORMAT_VERSION = 1;

/**
 * One completed model round: the assistant message and the tool results it produced. Its reasoning
 * is not kept: a restored round reads back changed (images detached), which unbinds the reasoning
 * after it, and reasoning has no size bound the heartbeat details could hold.
 */
export interface CheckpointRound {
  /** Zero-based index of the round within the step. */
  roundIndex: number;
  /** The assistant message (text and tool_use blocks) of the round. */
  assistant: ModelBlock[];
  /** One result per executed tool use, in full (references are resolved on load). */
  results: ToolResultBlock[];
}

/** Everything a retried attempt needs to continue where the failed one stopped. */
export interface CheckpointState {
  /** Completed rounds in order; round `i` has `roundIndex === i`. */
  rounds: CheckpointRound[];
  /** Usage of the model calls behind `rounds`, made by earlier attempts and not yet recorded. */
  usage: StepUsage;
}

/** Progress of one running step attempt that survives the attempt (a retry reads it back). */
export interface StepCheckpoint {
  /** The checkpointed rounds, or undefined when there is none, it is for another step or unreadable. */
  load(): Promise<CheckpointState | undefined>;
  /** Append a completed round; `usage` is the cumulative usage behind all saved rounds. */
  save(round: CheckpointRound, usage: StepUsage): Promise<void>;
  /** Heartbeat periodically until the returned function is called. */
  keepAlive(intervalMs?: number): () => void;
  /** Drop what the checkpoint stored outside the heartbeat; call once the step is over. */
  discard(): Promise<void>;
  /** Record how an attempt that will be retried ended (after keepAlive stopped), for the next one. */
  noteRetry(note: RetryNote): void;
  /** The last attempt end recorded with noteRetry, or undefined when there is none for this step. */
  lastRetry(): RetryNote | undefined;
}

/** A retried attempt's number, with a provider failure's reason and HTTP status (no text). */
const retryNoteSchema = z.object({
  attempt: z.number().int().positive(),
  reason: z.enum(RETRY_REASONS).optional(),
  upstreamStatus: z.number().int().min(UPSTREAM_STATUS_MIN).max(UPSTREAM_STATUS_MAX).optional(),
});

/** How a retried step attempt ended; no `reason` means a failure that is not a provider one. */
export type RetryNote = z.infer<typeof retryNoteSchema>;

const storedResultSchema = z.object({
  toolUseId: z.string(),
  isError: z.boolean(),
  content: z.string().optional(),
  ref: z.string().optional(),
  taint: z.array(z.string()).optional(),
  origin: z.array(originEntrySchema).optional(),
});
const storedRoundSchema = z.object({
  roundIndex: z.number().int().nonnegative(),
  assistant: z.array(z.object({ type: z.string() }).passthrough()),
  results: z.array(storedResultSchema),
});
const storedSchema = z.object({
  version: z.literal(FORMAT_VERSION),
  key: z.string(),
  rounds: z.array(storedRoundSchema),
  usage: stepUsageSchema,
});
export type Stored = z.infer<typeof storedSchema>;
export type StoredRound = z.infer<typeof storedRoundSchema>;

/** Where checkpoint details live between attempts. */
interface Backend {
  read(): unknown;
  write(details: unknown): void;
}

/** The taint and origin fields of a result, absent when it has none. */
function labelsOf({ taint, origin }: Pick<ToolResultBlock, 'taint' | 'origin'>) {
  return { ...(taint === undefined ? {} : { taint }), ...originField(origin) };
}

async function toStoredRound(
  round: CheckpointRound,
  key: string,
  store: ResultStore,
): Promise<StoredRound> {
  const results: StoredRound['results'] = [];
  for (const r of round.results) {
    // Image bytes never enter the checkpoint; a restored screenshot reads as detached.
    const { toolUseId, isError, content, ...rest } = detachImages(r);
    const labels = labelsOf(rest);
    if (Buffer.byteLength(content) <= CHECKPOINT_INLINE_LIMIT_BYTES) {
      results.push({ toolUseId, isError, content, ...labels });
      continue;
    }
    const ref = await store.put(`${key}/${String(round.roundIndex)}/${toolUseId}`, content);
    results.push({ toolUseId, isError, ref, ...labels });
  }
  const { roundIndex, assistant } = round;
  return { roundIndex, assistant, results };
}

/** Rebuild a round with every reference resolved; undefined when one no longer resolves. */
async function fromStoredRound(
  round: StoredRound,
  store: ResultStore,
): Promise<CheckpointRound | undefined> {
  const results: ToolResultBlock[] = [];
  for (const r of round.results) {
    const content = r.ref === undefined ? (r.content ?? '') : await store.get(r.ref);
    if (content === undefined) return undefined;
    const labels = labelsOf(r);
    results.push({
      type: 'tool_result',
      toolUseId: r.toolUseId,
      content,
      isError: r.isError,
      ...labels,
    });
  }
  return {
    roundIndex: round.roundIndex,
    assistant: round.assistant as unknown as ModelBlock[],
    results,
  };
}

async function resolveRounds(
  stored: StoredRound[],
  store: ResultStore,
): Promise<CheckpointRound[] | undefined> {
  const rounds: CheckpointRound[] = [];
  for (const [i, s] of stored.entries()) {
    const round = await fromStoredRound(s, store);
    // A gap would replay the conversation wrongly; start over instead.
    if (round === undefined || round.roundIndex !== i) return undefined;
    rounds.push(round);
  }
  return rounds;
}

function refsOf(stored: Stored | undefined): string[] {
  return (stored?.rounds ?? []).flatMap((r) =>
    r.results.flatMap((x) => (x.ref === undefined ? [] : [x.ref])),
  );
}

/** Heartbeat the current details every `intervalMs` until the returned function is called. */
function startKeepAlive(
  backend: Backend,
  current: () => Stored | undefined,
  intervalMs: number,
): () => void {
  const timer = setInterval(() => {
    try {
      backend.write(current());
    } catch {
      // The activity is already over; there is nothing left to keep alive.
    }
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

/** The details of this step with every reference resolved; undefined when unusable. */
async function readStored(
  backend: Backend,
  store: ResultStore,
  key: string,
): Promise<{ stored: Stored; state: CheckpointState } | undefined> {
  const parsed = storedSchema.safeParse(backend.read());
  if (!parsed.success || parsed.data.key !== key) return undefined;
  const rounds = await resolveRounds(parsed.data.rounds, store);
  if (rounds === undefined) return undefined;
  return { stored: parsed.data, state: { rounds, usage: parsed.data.usage } };
}

function withRound(
  current: Stored | undefined,
  next: { key: string; stored: StoredRound; usage: StepUsage },
): Stored {
  const { key, stored, usage } = next;
  return { version: FORMAT_VERSION, key, rounds: [...(current?.rounds ?? []), stored], usage };
}

/** Refuse every save after a failed one: the saved rounds would otherwise have a gap. */
function stopAfterFailure(
  save: (round: CheckpointRound, usage: StepUsage) => Promise<void>,
): StepCheckpoint['save'] {
  let broken = false;
  return async (round, usage) => {
    if (broken) throw new Error('step checkpoint: an earlier round could not be saved');
    try {
      await save(round, usage);
    } catch (error) {
      broken = true;
      throw error;
    }
  };
}

/** The retry note in heartbeat details saved under `key`, whatever else they hold. */
function readRetry(details: unknown, key: string): RetryNote | undefined {
  const parsed = z.object({ key: z.string(), retry: retryNoteSchema }).safeParse(details);
  return parsed.success && parsed.data.key === key ? parsed.data.retry : undefined;
}

function createCheckpoint(backend: Backend, store: ResultStore, key: string): StepCheckpoint {
  let current: Stored | undefined;
  return {
    async load() {
      const read = await readStored(backend, store, key);
      current = read?.stored;
      return read?.state;
    },
    save: stopAfterFailure(async (round, usage) => {
      const stored = await toStoredRound(round, key, store);
      current = await fitHeartbeat(withRound(current, { key, stored, usage }), key, store);
      backend.write(current);
    }),
    keepAlive: (intervalMs = KEEP_ALIVE_INTERVAL_MS) =>
      startKeepAlive(backend, () => current, intervalMs),
    async discard() {
      const refs = refsOf(current);
      current = undefined;
      await Promise.all(refs.map((ref) => store.remove(ref).catch(() => undefined)));
    },
    noteRetry: (retry) =>
      backend.write({ ...(current ?? { version: FORMAT_VERSION, key }), retry }),
    lastRetry: () => readRetry(backend.read(), key),
  };
}

/**
 * Checkpoint in the heartbeat details of the running Temporal activity: a retry of the activity
 * reads the last details back from `info.heartbeatDetails`. Must be used inside an activity.
 * @param key - identifies the step attempt chain; details saved under another key are ignored.
 * @param store - where results over the inline limit are kept.
 */
export function heartbeatCheckpoint(
  key: string,
  store: ResultStore = unavailableResultStore(),
): StepCheckpoint {
  return createCheckpoint(
    {
      read: () => Context.current().info.heartbeatDetails as unknown,
      write: (details) => {
        Context.current().heartbeat(details);
      },
    },
    store,
    key,
  );
}

/** Whether the caller runs inside a Temporal activity (where heartbeats work). */
export function inActivity(): boolean {
  try {
    Context.current();
    return true;
  } catch {
    return false;
  }
}

/** In-memory checkpoint for tests; `attempts` share one instance to model a retried activity. */
export function memoryCheckpoint(
  key: string,
  options: { store?: ResultStore; details?: { value: unknown } } = {},
): StepCheckpoint & { details: { value: unknown }; heartbeats(): number } {
  const details = options.details ?? { value: undefined };
  let beats = 0;
  const backend: Backend = {
    read: () => details.value,
    write: (d) => {
      beats += 1;
      // Details cross a JSON data converter in Temporal; mimic that.
      details.value = d === undefined ? undefined : JSON.parse(JSON.stringify(d));
    },
  };
  return {
    ...createCheckpoint(backend, options.store ?? memoryResultStore(), key),
    details,
    heartbeats: () => beats,
  };
}
