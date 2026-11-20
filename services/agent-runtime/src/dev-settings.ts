import type pg from 'pg';

/** Lowest and highest whole wave_width a user may store. */
const WAVE_WIDTH_RANGE = { min: 1, max: 16 } as const;
/** Lowest and highest whole check_budget_percent a user may store. */
const BUDGET_PERCENT_RANGE = { min: 10, max: 500 } as const;
const BUDGET_MODES = ['off', 'warn', 'fail'] as const;

/** What a user's development settings say for one agent, each value valid or its default. */
export interface DevSettingValues {
  /** Plan-task sub-agents of one plan running at once; null when the user set none. */
  waveWidth: number | null;
  rerunFailed: boolean;
  checkBudget: (typeof BUDGET_MODES)[number];
  checkBudgetPercent: number;
  affectedTests: boolean;
}

/** The contract's default of every setting: what a missing or malformed value reads as. */
export const DEV_SETTING_FALLBACK: DevSettingValues = {
  waveWidth: null,
  rerunFailed: true,
  checkBudget: 'warn',
  checkBudgetPercent: 50,
  affectedTests: true,
};

const DEV_SETTINGS = 'SELECT runtime.dev_settings_for($1, $2) AS settings';

/** The `value` of one key of the dev_settings_for answer; undefined when absent. */
function valueOf(answer: unknown, key: string): unknown {
  if (typeof answer !== 'object' || answer === null) return undefined;
  const entry = (answer as Record<string, unknown>)[key];
  if (typeof entry !== 'object' || entry === null) return undefined;
  return (entry as Record<string, unknown>)['value'];
}

function whole(v: unknown, range: { min: number; max: number }): v is number {
  return Number.isInteger(v) && (v as number) >= range.min && (v as number) <= range.max;
}

function flag(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/**
 * Read a dev_settings_for answer defensively: every value that is missing, of the wrong type or
 * out of range reads as its default. Never throws.
 * @param answer - the parsed jsonb of runtime.dev_settings_for.
 */
export function parseDevSettings(answer: unknown): DevSettingValues {
  const d = DEV_SETTING_FALLBACK;
  const mode = valueOf(answer, 'check_budget');
  const percent = valueOf(answer, 'check_budget_percent');
  const width = valueOf(answer, 'wave_width');
  return {
    waveWidth: whole(width, WAVE_WIDTH_RANGE) ? width : d.waveWidth,
    rerunFailed: flag(valueOf(answer, 'rerun_failed'), d.rerunFailed),
    checkBudget: BUDGET_MODES.find((m) => m === mode) ?? d.checkBudget,
    checkBudgetPercent: whole(percent, BUDGET_PERCENT_RANGE) ? percent : d.checkBudgetPercent,
    affectedTests: flag(valueOf(answer, 'affected_tests'), d.affectedTests),
  };
}

/**
 * The user's development settings for one agent (an agent's own value wins over the user's).
 * A bad stored value reads as its default; a failed query rejects and the caller decides.
 * @param c - a client inside the user's withUserContext (app.user_id set).
 * @param agentId - the agent ULID.
 * @param repoKey - the repository key, or null for none.
 */
export async function loadDevSettings(
  c: pg.PoolClient,
  agentId: string,
  repoKey: string | null,
): Promise<DevSettingValues> {
  const res = await c.query<{ settings: unknown }>(DEV_SETTINGS, [agentId, repoKey]);
  return parseDevSettings(res.rows[0]?.settings);
}
