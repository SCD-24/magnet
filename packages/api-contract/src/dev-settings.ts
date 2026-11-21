/**
 * The development settings catalogue. One store, `runtime.dev_setting`, holds the rows; only the
 * user writes it through the Platform API. DEV_SETTINGS lists per key its kind, allowed scopes,
 * safe default, limits, whether it is on, where it is enforced and what loosens it. A key that is
 * not on is not listed, accepted or shown. Resolution: the agent row, else the user row, else the
 * default; a repo-scoped key reads only the repo row.
 */
import { z } from 'zod';
import {
  FOLLOW_UP_DAYS_DEFAULT,
  FOLLOW_UP_DAYS_MAX,
  FOLLOW_UP_EVERY_MINUTES,
} from './plan-after-pr.js';
import {
  approvalWeaker,
  memberAdded,
  neverLoosens as never,
  reviewOff,
  specValueSchema,
  switchedOff,
  thresholdLoosened,
  type DevSettingScope,
  type DevSettingSpec,
  type DevSettingValue,
} from './dev-settings-values.js';

export * from './dev-settings-values.js';

/** The keys, in catalogue order. */
export const DEV_SETTING_KEYS = [
  'require_gate',
  'force_with_lease',
  'no_checks',
  'follow_up',
  'follow_up_days',
  'follow_up_minutes',
  'plan_approval',
  'plan_approval_tasks',
  'review_mode',
  'verify_attempts',
  'gate_clauses_off',
  'wave_width',
  'rerun_failed',
  'job_minutes_max',
  'registry_hosts',
  'check_budget',
  'check_budget_percent',
  'affected_tests',
  'test_first',
  'question_style',
  'map_in_repo',
] as const;
export type DevSettingKey = (typeof DEV_SETTING_KEYS)[number];

/** A reserved key: the generic settings routes refuse it. */
export const DEV_STANDARDS_KEY = 'standards';

/** The codes the settings routes answer with. */
export const DEV_SETTING_ERROR_CODES = [
  'setting_unknown',
  'setting_invalid',
  'setting_scope',
  'setting_cap',
] as const;
export type DevSettingErrorCode = (typeof DEV_SETTING_ERROR_CODES)[number];

/** Most keys one write may name, set and cleared together. */
export const PUT_DEV_SETTINGS_KEYS_MAX = 32;

const USER_AGENT: DevSettingScope[] = ['user', 'agent'];
const USER_ONLY: DevSettingScope[] = ['user'];
const MINUTES_QUICK = 15;
const MINUTES_SLOW = 60;
const FOLLOW_UP_MINUTES = [MINUTES_QUICK, FOLLOW_UP_EVERY_MINUTES, MINUTES_SLOW] as const;
const GATE_CLAUSES = ['checks', 'findings', 'base', 'check_files'] as const;
type SpecInput = Omit<DevSettingSpec, 'loosens' | 'scopes'> & {
  scopes?: DevSettingScope[];
  loosens?: DevSettingSpec['loosens'];
};

/** Fills the scopes (user and agent) and the loosening rule (never) a spec leaves out. */
function spec(input: SpecInput): DevSettingSpec {
  return { scopes: USER_AGENT, loosens: never, ...input };
}

const PLANNING = [
  spec({
    key: 'require_gate',
    kind: 'switch',
    default: false,
    on: true,
    enforced: 'store',
    group: 'review',
    label: 'Require the gate before a pull request',
    help: 'Off by default. When on, a pull request waits for the gate. Switching it off needs a step-up sign-in.',
    loosens: switchedOff,
  }),
  spec({
    key: 'force_with_lease',
    kind: 'switch',
    default: false,
    on: true,
    enforced: 'guidance',
    group: 'after_pr',
    label: 'Allow a forced push with a lease',
    help: 'Off by default. When on, the lead may replace its own pushed branch, but only if nobody else pushed to it.',
  }),
  spec({
    key: 'no_checks',
    kind: 'switch',
    scopes: ['repo'],
    default: false,
    on: true,
    enforced: 'store',
    group: 'checks',
    label: 'This repository has no checks',
    help: 'Off by default. Turn it on for a repository that has no build or test commands to run.',
  }),
  spec({
    key: 'follow_up',
    kind: 'switch',
    scopes: USER_ONLY,
    default: true,
    on: true,
    enforced: 'store',
    group: 'after_pr',
    label: 'Follow a pull request after it opens',
    help: 'On by default. The lead keeps watching the pull request and its checks for a few days.',
  }),
  spec({
    key: 'follow_up_days',
    kind: 'number',
    scopes: USER_ONLY,
    default: FOLLOW_UP_DAYS_DEFAULT,
    min: 1,
    max: FOLLOW_UP_DAYS_MAX,
    on: true,
    enforced: 'store',
    group: 'after_pr',
    label: 'Days to follow a pull request',
    help: `The default is ${FOLLOW_UP_DAYS_DEFAULT} days. The most you can set is ${FOLLOW_UP_DAYS_MAX} days.`,
  }),
  spec({
    key: 'follow_up_minutes',
    kind: 'choice',
    scopes: USER_ONLY,
    default: FOLLOW_UP_EVERY_MINUTES,
    choices: FOLLOW_UP_MINUTES,
    on: true,
    enforced: 'store',
    group: 'after_pr',
    label: 'Minutes between follow-up checks',
    help: 'The default is 30 minutes. You can pick 15, 30 or 60.',
  }),
  spec({
    key: 'plan_approval',
    kind: 'choice',
    default: 'risky',
    choices: ['always', 'risky', 'never'],
    on: true,
    enforced: 'store',
    group: 'planning',
    label: 'When a plan needs your approval',
    help: 'The default is risky: only plans that touch risky work wait for you. Pick always or never.',
    loosens: approvalWeaker,
  }),
  spec({
    key: 'plan_approval_tasks',
    kind: 'number',
    default: 0,
    min: 0,
    max: 40,
    on: true,
    enforced: 'store',
    group: 'planning',
    label: 'Task count that needs approval',
    help: 'The default is 0, which is off. A plan with more tasks than this waits for your approval.',
    loosens: thresholdLoosened,
  }),
];

const REVIEW_AND_RUN = [
  spec({
    key: 'review_mode',
    kind: 'choice',
    default: 'before_ship',
    choices: ['before_ship', 'per_wave', 'off'],
    on: true,
    enforced: 'store',
    group: 'review',
    label: 'When the work is reviewed',
    help: 'The default is before_ship: one review before the pull request. per_wave reviews each wave.',
    loosens: reviewOff,
  }),
  spec({
    key: 'verify_attempts',
    kind: 'number',
    default: 3,
    min: 1,
    max: 10,
    on: true,
    enforced: 'store',
    group: 'checks',
    label: 'Tries to pass the checks',
    help: 'The default is 3. A task that fails its checks this many times is handed back.',
  }),
  spec({
    key: 'gate_clauses_off',
    kind: 'set',
    default: [],
    choices: GATE_CLAUSES,
    on: true,
    enforced: 'store',
    group: 'review',
    label: 'Gate clauses switched off',
    help: 'The default is an empty list: every gate clause applies. Add a clause to skip it.',
    loosens: memberAdded,
  }),
  spec({
    key: 'wave_width',
    kind: 'number',
    default: null,
    min: 1,
    max: 16,
    on: true,
    enforced: 'runtime',
    group: 'sub_agents',
    label: 'Sub-agents at once',
    help: 'Not set by default: the lead picks the width. Set a number to cap how many run together.',
  }),
  spec({
    key: 'rerun_failed',
    kind: 'switch',
    default: true,
    on: true,
    enforced: 'runtime',
    group: 'sub_agents',
    label: 'Run a failed task again',
    help: 'On by default. A task that fails is run once more before the lead gives up.',
  }),
];

const JOBS_AND_CHECKS = [
  spec({
    key: 'job_minutes_max',
    kind: 'number',
    default: 120,
    min: 1,
    max: 120,
    on: true,
    enforced: 'guard',
    group: 'jobs_network',
    label: 'Longest job in minutes',
    help: 'The default is 120 minutes. The Policy Guard blocks a longer job.',
  }),
  spec({
    key: 'registry_hosts',
    kind: 'hosts',
    scopes: USER_ONLY,
    default: [],
    on: true,
    enforced: 'guard',
    group: 'jobs_network',
    label: 'Extra package hosts',
    help: 'Hosts added here are reached only while you attend the run. Unattended runs use the fixed list. Added hosts get no credentials.',
    loosens: memberAdded,
  }),
  spec({
    key: 'check_budget',
    kind: 'choice',
    default: 'warn',
    choices: ['off', 'warn', 'fail'],
    on: true,
    enforced: 'runtime',
    group: 'checks',
    label: 'Check time budget',
    help: 'The default is warn: a slow check is reported. fail stops a check over its budget; it counts as timed out. off does not look.',
  }),
  spec({
    key: 'check_budget_percent',
    kind: 'number',
    default: 50,
    min: 10,
    max: 500,
    on: true,
    enforced: 'runtime',
    group: 'checks',
    label: 'Check budget share in percent',
    help: 'The default is 50 percent of the time the checks usually take, added on top.',
  }),
  spec({
    key: 'affected_tests',
    kind: 'switch',
    default: true,
    on: true,
    enforced: 'runtime',
    group: 'checks',
    label: 'Run only the affected tests',
    help: 'On by default. Only tests that touch the changed files run while a task is built.',
  }),
];

const GUIDANCE = [
  spec({
    key: 'test_first',
    kind: 'switch',
    default: false,
    on: true,
    enforced: 'guidance',
    group: 'planning',
    label: 'Write the test first',
    help: 'Off by default. When on, the agent is told to write a failing test before the change.',
  }),
  spec({
    key: 'question_style',
    kind: 'choice',
    default: 'ask',
    choices: ['ask', 'assume_and_note'],
    on: true,
    enforced: 'guidance',
    group: 'planning',
    label: 'How the agent handles a gap',
    help: 'The default is ask: the agent asks you. assume_and_note makes a choice and writes it down.',
  }),
  spec({
    key: 'map_in_repo',
    kind: 'switch',
    default: false,
    on: true,
    enforced: 'guidance',
    group: 'planning',
    label: 'Keep the code map in the repository',
    help: 'Off by default. When on, the agent is told to keep its map of the code in the repository.',
  }),
];

/** The catalogue: one spec per key. */
export const DEV_SETTINGS = Object.fromEntries(
  [...PLANNING, ...REVIEW_AND_RUN, ...JOBS_AND_CHECKS, ...GUIDANCE].map((s) => [s.key, s]),
) as Readonly<Record<DevSettingKey, DevSettingSpec>>;

/** True when the value is a catalogue key. */
export function isDevSettingKey(value: string): value is DevSettingKey {
  return Object.prototype.hasOwnProperty.call(DEV_SETTINGS, value);
}

/** The keys that are on, in catalogue order. */
export function onDevSettingKeys(): DevSettingKey[] {
  return DEV_SETTING_KEYS.filter((key) => DEV_SETTINGS[key].on);
}

/** The zod schema of one value of the key. */
export function devSettingValue(key: DevSettingKey): z.ZodType<DevSettingValue> {
  return specValueSchema(DEV_SETTINGS[key]);
}

/** True when changing the key from `before` to `after` lowers a safeguard; undefined = default. */
export function devSettingLoosens(
  key: DevSettingKey,
  before: DevSettingValue | undefined,
  after: DevSettingValue | undefined,
): boolean {
  const { default: fallback, loosens } = DEV_SETTINGS[key];
  return loosens(before === undefined ? fallback : before, after === undefined ? fallback : after);
}

const keyEnum = z.enum(DEV_SETTING_KEYS);

/** The effective values of the keys that are on, each with where it came from. */
export const DevSettingsView = z.object({
  values: z.partialRecord(
    keyEnum,
    z.object({
      value: z.json(),
      source: z.enum(['default', 'user', 'agent', 'repo']),
    }),
  ),
});
export type DevSettingsView = z.infer<typeof DevSettingsView>;

/** True when the write names a key to set or clear and no key twice. */
function bodyKeysValid(body: { set?: object; clear?: string[] }): boolean {
  const set = Object.keys(body.set ?? {});
  const clear = body.clear ?? [];
  const total = set.length + clear.length;
  if (total === 0 || total > PUT_DEV_SETTINGS_KEYS_MAX) return false;
  return !clear.some((key) => set.includes(key));
}

/** A write: values to set and keys to clear. The routes check each value against its schema. */
export const PutDevSettingsBody = z
  .strictObject({
    set: z.partialRecord(keyEnum, z.json()).optional(),
    clear: z.array(keyEnum).optional(),
  })
  .refine(bodyKeysValid, { message: 'name 1..32 keys, none in both lists' });
export type PutDevSettingsBody = z.infer<typeof PutDevSettingsBody>;
