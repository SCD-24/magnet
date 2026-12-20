export interface BudgetSpendRow {
  daily: string | null;
  monthly: string | null;
  today: string;
  month: string;
}

export const SPEND_REFRESH_CALLS = 5;
export const SPEND_REFRESH_MS = 15_000;
export const NEAR_LIMIT_PERCENT = 10n;
const PERCENT = 100n;

export type SpendReader = () => Promise<BudgetSpendRow | undefined>;

export type RunningSpend = (pendingMicros: bigint) => Promise<BudgetSpendRow | undefined>;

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
  readAt: number;
  served: number;
}

function refreshDue(snap: Snapshot, pending: bigint, at: number): boolean {
  if (snap.served >= SPEND_REFRESH_CALLS || at - snap.readAt >= SPEND_REFRESH_MS) return true;
  return snap.row !== undefined && nearLimit(snap.row, pending);
}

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
