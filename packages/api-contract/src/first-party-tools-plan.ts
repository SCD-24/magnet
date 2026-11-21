/**
 * The `plan` tool seed: its schema, description and risk classes, built on the plan contract.
 */
import {
  CHECK_PROPOSAL,
  CHECK_RESULT,
  FINDING_IDS,
  FINDING_ITEM,
  PLAN_ID,
  PR_REPORT,
  REPO_PATH,
  REPO_STANDARDS,
  RISK_FLAGS,
  TASK_CHANGE,
  TASK_ITEM,
  taskIds,
  text,
} from './first-party-tools-plan-fields.js';
import {
  CHECKS_MAX_OTHER,
  CHECKS_MAX_SETUP,
  PLAN_ACTIONS,
  PLAN_CONTEXT_MAX,
  PLAN_DECISION_KINDS,
  PLAN_DESTINATION,
  PLAN_MAP_MAX_CHARS,
  PLAN_MAX_CHECKS_PER_VERIFY,
  PLAN_MAX_FINDINGS,
  PLAN_MAX_TASKS,
  PLAN_REF_MAX,
  PLAN_REPO_MAX,
  PLAN_REVIEW_VERDICTS,
  PLAN_SHA_PATTERN,
  PLAN_SHOW_VIEWS,
  PLAN_STATE_TARGETS,
  PLAN_TASK_OPS,
  PLAN_TEXT_MAX,
} from './plan.js';

/** Most checks one proposal carries: the setup check and every other tier. */
const CHECK_PROPOSALS_PER_CALL = CHECKS_MAX_SETUP + CHECKS_MAX_OTHER;

const REPO = {
  type: 'string',
  minLength: 1,
  maxLength: PLAN_REPO_MAX,
  description: 'The repository: a remote URL or a ~/ path on your computer.',
};
const COMMIT = { type: 'string', pattern: PLAN_SHA_PATTERN, description: 'Full commit sha.' };
const REF = (description: string): Record<string, unknown> => text(PLAN_REF_MAX, description);
const NEW_TASKS = {
  type: 'array',
  maxItems: PLAN_MAX_TASKS,
  items: TASK_ITEM,
  description: 'The tasks, each in a wave.',
};

/** The plan fields create sets and update may change. */
const PLAN_FIELDS: Record<string, unknown> = {
  goal: text(PLAN_TEXT_MAX, 'What the change achieves.'),
  out_of_scope: text(PLAN_TEXT_MAX, 'What the change leaves alone.'),
  assumptions: text(PLAN_TEXT_MAX, 'What the plan takes as given.'),
  impact: text(PLAN_TEXT_MAX, 'What else the change touches: callers, data, contracts.'),
  base_ref: REF('Branch or ref the work starts from.'),
  base_sha: COMMIT,
  branch: REF('Branch the work is done on.'),
  risk: RISK_FLAGS,
};

/** One action's entry: description, destination and an object input schema. */
function action(
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return {
    description,
    destination: PLAN_DESTINATION,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  };
}

function enumOf(values: readonly string[], description: string): Record<string, unknown> {
  return { type: 'string', enum: [...values], description };
}

const ACTIONS: Record<string, Record<string, unknown>> = {
  create: action(
    'Start a plan for a code change in one repository: the request, the goal and the tasks in waves. Returns the plan id and what to do next.',
    {
      repo: REPO,
      request: text(PLAN_TEXT_MAX, 'What the user asked for, in their words.'),
      ...PLAN_FIELDS,
      tasks: NEW_TASKS,
    },
    ['repo', 'request', 'goal'],
  ),
  show: action(
    'Read a plan: its summary, the next step, one task brief, the findings or the checks. Name the plan or the repo, never both.',
    {
      plan: PLAN_ID,
      repo: REPO,
      view: enumOf(PLAN_SHOW_VIEWS, 'What to show. Default summary.'),
      ids: taskIds('Tasks to show, for the brief view.'),
    },
  ),
  update: action(
    'Change an open plan: its fields, or add, change, remove or reopen tasks. Returns the updated summary.',
    {
      plan: PLAN_ID,
      ...PLAN_FIELDS,
      remote: REPO,
      repo_standards: REPO_STANDARDS,
      add_tasks: NEW_TASKS,
      change_tasks: { type: 'array', maxItems: PLAN_MAX_TASKS, items: TASK_CHANGE },
      remove_tasks: taskIds('Tasks to remove.'),
      reopen_tasks: taskIds('Done tasks to open again.'),
    },
    ['plan'],
  ),
  task: action(
    'Start tasks when you begin them, or mark them blocked with the reason. Returns their new status.',
    {
      plan: PLAN_ID,
      op: enumOf(PLAN_TASK_OPS, 'start or block.'),
      ids: taskIds('The tasks.'),
      reason: text(PLAN_TEXT_MAX, 'Why the tasks are blocked.'),
      branch: REF('Branch the tasks are done on.'),
    },
    ['plan', 'op', 'ids'],
  ),
  verify: action(
    'Verify the started tasks of a wave or of the whole plan. When the repository has approved checks, magnet runs them itself on the head commit of the plan branch in a clean copy: give repo_path. Only when it has none, report your own results with commit and checks; they are recorded as self-run.',
    {
      plan: PLAN_ID,
      scope: enumOf(['wave', 'plan'], 'One wave or the whole plan.'),
      wave: { type: 'integer', minimum: 1, description: 'The wave, for scope wave.' },
      repo_path: REPO_PATH,
      commit: COMMIT,
      checks: {
        type: 'array',
        minItems: 1,
        maxItems: PLAN_MAX_CHECKS_PER_VERIFY,
        items: CHECK_RESULT,
      },
    },
    ['plan', 'scope'],
  ),
  review: action(
    'Ask for an independent review of a commit once the plan is verified. Returns the review to wait for.',
    {
      plan: PLAN_ID,
      commit: COMMIT,
      context: text(PLAN_CONTEXT_MAX, 'What the reviewer should know.'),
    },
    ['plan', 'commit'],
  ),
  record_review: action(
    'As the reviewer, record your verdict, a summary and the findings. Returns what was recorded.',
    {
      verdict: enumOf(PLAN_REVIEW_VERDICTS, 'pass or changes_requested.'),
      summary: text(PLAN_TEXT_MAX, 'What you reviewed and what you found.'),
      findings: { type: 'array', maxItems: PLAN_MAX_FINDINGS, items: FINDING_ITEM },
    },
    ['verdict', 'summary', 'findings'],
  ),
  finding: action(
    'Resolve review findings with the reason, or turn them into a task that fixes them. Returns the open findings left.',
    {
      plan: PLAN_ID,
      op: enumOf(['resolve', 'fix_task'], 'resolve or fix_task.'),
      ids: FINDING_IDS,
      reason: text(PLAN_TEXT_MAX, 'Why the findings are resolved.'),
      task: TASK_ITEM,
    },
    ['plan', 'op', 'ids'],
  ),
  map: action(
    'Read or write the map of a repository: where things are and how to build and test it. Name the plan or the repo, never both.',
    {
      plan: PLAN_ID,
      repo: REPO,
      op: enumOf(['read', 'write'], 'read or write.'),
      map: text(PLAN_MAP_MAX_CHARS, 'The whole map, for write.'),
    },
    ['op'],
  ),
  checks: action(
    'Propose the commands that prove this repository works: one setup command that installs dependencies, fast checks for every wave, slow checks for the end. The user approves them once, with the script each one runs.',
    {
      plan: PLAN_ID,
      repo_path: REPO_PATH,
      checks: {
        type: 'array',
        minItems: 1,
        maxItems: CHECK_PROPOSALS_PER_CALL,
        items: CHECK_PROPOSAL,
      },
    },
    ['plan', 'repo_path', 'checks'],
  ),
  ship: action(
    'Mark a verified plan shipped, with the pull request or the pushed commit. Returns the shipped plan. After the pull request exists, report what the connector shows with pr (state and checks); a call carries result or pr, not both.',
    {
      plan: PLAN_ID,
      repo_path: { ...REPO_PATH, description: 'needed when magnet computes the ship gate' },
      result: {
        type: 'object',
        properties: {
          pr_url: {
            type: 'string',
            pattern: '^https://[^\\s"<>]+$',
            maxLength: PLAN_REPO_MAX,
            description: 'https URL of the pull request.',
          },
          pr_number: { type: 'integer', minimum: 1, description: 'Number of the pull request.' },
          pushed_sha: COMMIT,
        },
        additionalProperties: false,
      },
      pr: PR_REPORT,
    },
    ['plan'],
  ),
  state: action(
    'Pause, resume, abandon or reopen a plan, or mark that it needs the user with your question. Returns the new status.',
    {
      plan: PLAN_ID,
      to: enumOf(PLAN_STATE_TARGETS, 'The new state.'),
      reason: text(PLAN_TEXT_MAX, 'Why.'),
      question: text(PLAN_TEXT_MAX, 'What you need the user to answer, for needs_user.'),
    },
    ['plan', 'to'],
  ),
  note: action(
    'Write a note on a plan for whoever works on it next. Returns the note count.',
    { plan: PLAN_ID, text: text(PLAN_TEXT_MAX, 'The note.') },
    ['plan', 'text'],
  ),
  decision: action(
    'Record a decision you made on a plan and why. Returns the decision count.',
    {
      plan: PLAN_ID,
      kind: enumOf(PLAN_DECISION_KINDS, 'What the decision is about.'),
      text: text(PLAN_TEXT_MAX, 'The decision and why.'),
    },
    ['plan', 'kind', 'text'],
  ),
};

/** The `plan` tool schema: one entry per plan action, in PLAN_ACTIONS order. */
export const PLAN_SCHEMA: Record<string, unknown> = {
  allowed_domains: [PLAN_DESTINATION],
  actions: Object.fromEntries(PLAN_ACTIONS.map((row) => [row.name, ACTIONS[row.name]])),
};

/** Model-facing description of the `plan` tool. */
export const PLAN_DESCRIPTION =
  'A plan is how you organise a code change in a repository: the goal, the tasks in waves, the checks, the review and the shipping. It is your record across tasks, so read it before you start and keep it current as you work.';

/** Risk class per `plan` action. */
export const PLAN_RISK_CLASSES: Record<string, string> = Object.fromEntries(
  PLAN_ACTIONS.map((row) => [row.name, row.risk]),
);
