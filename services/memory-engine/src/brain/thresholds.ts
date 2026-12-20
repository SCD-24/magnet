export const BASE_RATE_WINDOW_DAYS = 90;

export const MS_PER_DAY = 86_400_000;

export const MIN_OBSERVATIONS = 3;

export const SURPRISE_SUCCESS_RATE = 0.7;

export const ACTIVATION_TASKS_FLOOR = 2;

export const STRONG_RUNS_FLOOR = 5;

export const STRONG_DAYS_FLOOR = 3;

export const DEMOTION_FAILURES = 2;

export const CHEAPER_FACTOR = 3;

export const CHEAPER_MIN_RUNS = 5;

export const RETEST_ONE_IN = 10;

export const ARCHIVE_AFTER_DAYS = 60;

export const CONNECTION_MIN_PROGRAMS = 3;

export const SIGNAL_MIN_SERVED_TASKS = 5;

export const SIGNAL_RATE_MARGIN = 0.3;

export const TAKEOVER_AFTER_ACTION_MS = 120_000;

export interface Thresholds {
  readonly baseRateMinObservations: number;
  readonly surpriseSuccessRate: number;
  readonly activationTasks: number;
  readonly strongRuns: number;
  readonly strongDays: number;
  readonly demotionFailures: number;
  readonly cheaperFactor: number;
  readonly retestOneIn: number;
  readonly archiveAfterDays: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  baseRateMinObservations: MIN_OBSERVATIONS,
  surpriseSuccessRate: SURPRISE_SUCCESS_RATE,
  activationTasks: ACTIVATION_TASKS_FLOOR,
  strongRuns: STRONG_RUNS_FLOOR,
  strongDays: STRONG_DAYS_FLOOR,
  demotionFailures: DEMOTION_FAILURES,
  cheaperFactor: CHEAPER_FACTOR,
  retestOneIn: RETEST_ONE_IN,
  archiveAfterDays: ARCHIVE_AFTER_DAYS,
};

export interface Tunable {
  readonly name: keyof Thresholds;
  readonly defaultValue: number;
  readonly floor: number;
  readonly ceiling: number;
  readonly direction: 'up' | 'either';
}

const CEILING: Thresholds = {
  baseRateMinObservations: 10,
  surpriseSuccessRate: 0.95,
  activationTasks: 5,
  strongRuns: 12,
  strongDays: 7,
  demotionFailures: 4,
  cheaperFactor: 6,
  retestOneIn: 20,
  archiveAfterDays: 180,
};

const RETEST_LOWEST = 5;

const band = (name: keyof Thresholds): Tunable => ({
  name,
  defaultValue: DEFAULT_THRESHOLDS[name],
  floor: DEFAULT_THRESHOLDS[name],
  ceiling: CEILING[name],
  direction: 'up',
});

export const TUNABLE: readonly Tunable[] = [
  band('baseRateMinObservations'),
  band('surpriseSuccessRate'),
  band('activationTasks'),
  band('strongRuns'),
  band('strongDays'),
  band('demotionFailures'),
  band('cheaperFactor'),
  { ...band('retestOneIn'), floor: RETEST_LOWEST, direction: 'either' },
  band('archiveAfterDays'),
];
