/** The agent's budget limits and recorded spend, as text (micro-dollar bigints). */
export interface BudgetSpendRow {
  daily: string | null;
  monthly: string | null;
  today: string;
  month: string;
}

/** Budget checks one read of the recorded spend may serve before it is read again (safety refresh). */
export const SPEND_REFRESH_CALLS = 5;
/** Age (ms) after which the recorded spend is read again before the next check (safety refresh). */
export const SPEND_REFRESH_MS = 15_000;
/** Within this percent of a limit, the recorded spend is read again before every check. */
export const NEAR_LIMIT_PERCENT = 10n;
const PERCENT = 100n;

/** Reads the budget row and recorded spend; undefined when the agent has no budget row. */
export type SpendReader = () => Promise<BudgetSpendRow | undefined>;

/** The recorded spend a check compares, given this step's calls not yet recorded. */
export type RunningSpend = (pendingMicros: bigint) => Promise<BudgetSpendRow | undefined>;

/**
 * Whether the recorded spend plus `pending` is within NEAR_LIMIT_PERCENT of a daily or monthly
 * limit (or over it). A limit of 0 is always near.
 */
export function nearLimit(row: BudgetSpendRow, pending: bigint): boolean {
  const periods = [
    { limit: row.daily, spent: row.today },
    { limit: row.monthly, spent: row.month },
  ];
  return periods.some(
    ({ limit, spent }) =>
      limit !== null &&
      (BigInt(spent) + pending) * PERCENT >= BigInt(limit) * (PERCENT - NEAR_LIMIT_PERCENT),
  );
}

interface Snapshot {
  row: BudgetSpendRow | undefined;
  /** Clock reading taken just before the read. */
  readAt: number;
  /** Checks this read has served. */
  served: number;
}

function refreshDue(snap: Snapshot, pending: bigint, at: number): boolean {
  if (snap.served >= SPEND_REFRESH_CALLS || at - snap.readAt >= SPEND_REFRESH_MS) return true;
  return snap.row !== undefined && nearLimit(snap.row, pending);
}

/**
 * The recorded spend of one step attempt. A step's own calls are recorded only when it ends, so
 * the running total of a check is this spend plus the step's in-memory usage (`pendingMicros`).
 * The spend is read at the first check (each attempt, including a resumed step, starts with a
 * read), again once SPEND_REFRESH_CALLS checks or SPEND_REFRESH_MS have passed, and before every
 * check whose running total is within NEAR_LIMIT_PERCENT of a limit, as an uncached read would.
 * @param read - the database read.
 * @param now - clock in epoch ms.
 * @returns the per-check spend lookup.
 */
export function createRunningSpend(read: SpendReader, now: () => number): RunningSpend {
  let snap: Snapshot | undefined;
  return async (pendingMicros) => {
    const at = now();
    if (snap === undefined || refreshDue(snap, pendingMicros, at)) {
      snap = { row: await read(), readAt: at, served: 0 };
    }
    snap.served++;
    return snap.row;
  };
}
