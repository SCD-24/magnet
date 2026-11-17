/**
 * JSON Schema fragments the plan tool's actions share, built from the limits and patterns of the
 * plan contract.
 */
import {
  PLAN_BRIEF_MAX,
  PLAN_CHECK_TIERS,
  PLAN_COMMAND_MAX,
  PLAN_COMPLEXITIES,
  PLAN_FILES_MAX,
  PLAN_FINDING_SEVERITIES,
  PLAN_ID_PATTERN,
  PLAN_MAX_IDS,
  PLAN_MAX_WAVES,
  PLAN_PATH_MAX,
  PLAN_RISK_FLAGS,
  PLAN_TASK_ID_PATTERN,
  PLAN_TEXT_MAX,
  PLAN_TITLE_MAX,
} from './plan.js';

/**
 * A free text property.
 * @param max most characters
 * @param description what the field holds
 * @returns the property schema
 */
export function text(max: number, description: string): Record<string, unknown> {
  return { type: 'string', minLength: 1, maxLength: max, description };
}

/** The plan id property. */
export const PLAN_ID: Record<string, unknown> = {
  type: 'string',
  pattern: PLAN_ID_PATTERN,
  description: 'Id of the plan.',
};

/** One task id. */
const TASK_ID: Record<string, unknown> = {
  type: 'string',
  pattern: PLAN_TASK_ID_PATTERN,
  description: 'Id of a task in the plan.',
};

/**
 * A list of task ids.
 * @param description what the ids name
 * @returns the property schema
 */
export function taskIds(description: string): Record<string, unknown> {
  return { type: 'array', minItems: 1, maxItems: PLAN_MAX_IDS, items: TASK_ID, description };
}

/** A list of finding ids (ULIDs). */
export const FINDING_IDS: Record<string, unknown> = {
  type: 'array',
  minItems: 1,
  maxItems: PLAN_MAX_IDS,
  items: { type: 'string', pattern: PLAN_ID_PATTERN },
  description: 'Ids of the findings.',
};

/** A list of file paths. */
function paths(description: string): Record<string, unknown> {
  return {
    type: 'array',
    maxItems: PLAN_FILES_MAX,
    items: { type: 'string', minLength: 1, maxLength: PLAN_PATH_MAX },
    description,
  };
}

/** The fields of one task. */
const TASK_FIELDS: Record<string, unknown> = {
  id: TASK_ID,
  wave: {
    type: 'integer',
    minimum: 1,
    maximum: PLAN_MAX_WAVES,
    description: 'Wave the task runs in; a wave starts when the one before it is verified.',
  },
  title: text(PLAN_TITLE_MAX, 'Short title of the task.'),
  brief: text(PLAN_BRIEF_MAX, 'What the task changes and how, for whoever does it.'),
  files: paths('Files the task changes.'),
  shared_files: paths('Files other tasks of the same wave also change.'),
  complexity: { type: 'string', enum: [...PLAN_COMPLEXITIES], description: 'How hard it is.' },
  done_when: text(PLAN_TEXT_MAX, 'How to tell the task is done.'),
};

/** One new task. */
export const TASK_ITEM: Record<string, unknown> = {
  type: 'object',
  properties: TASK_FIELDS,
  required: ['id', 'wave', 'title', 'brief', 'files', 'complexity', 'done_when'],
  additionalProperties: false,
};

/** A change to one task: its id and the fields that change. */
export const TASK_CHANGE: Record<string, unknown> = {
  type: 'object',
  properties: TASK_FIELDS,
  required: ['id'],
  additionalProperties: false,
};

/** The risk flags a plan may carry. */
export const RISK_FLAGS: Record<string, unknown> = {
  type: 'object',
  properties: Object.fromEntries(PLAN_RISK_FLAGS.map((flag) => [flag, { type: 'boolean' }])),
  additionalProperties: false,
  description: 'What the change puts at risk.',
};

/** The result of one check that ran. */
export const CHECK_RESULT: Record<string, unknown> = {
  type: 'object',
  properties: {
    command: text(PLAN_COMMAND_MAX, 'The command that ran.'),
    exit_code: { type: 'integer', description: 'Its exit code.' },
    summary: text(PLAN_TEXT_MAX, 'What the output said.'),
  },
  required: ['command', 'exit_code'],
  additionalProperties: false,
};

/** One review finding. */
export const FINDING_ITEM: Record<string, unknown> = {
  type: 'object',
  properties: {
    severity: { type: 'string', enum: [...PLAN_FINDING_SEVERITIES] },
    file: text(PLAN_PATH_MAX, 'File the finding is in.'),
    line: { type: 'integer', minimum: 1, description: 'Line the finding is on.' },
    text: text(PLAN_TEXT_MAX, 'What is wrong and how it fails.'),
  },
  required: ['severity', 'text'],
  additionalProperties: false,
};

/** One proposed check. */
export const CHECK_PROPOSAL: Record<string, unknown> = {
  type: 'object',
  properties: {
    tier: { type: 'string', enum: [...PLAN_CHECK_TIERS], description: 'When the check runs.' },
    command: text(PLAN_COMMAND_MAX, 'The command to run.'),
    paths: paths('Paths whose change makes the check run; none means always.'),
  },
  required: ['tier', 'command'],
  additionalProperties: false,
};
