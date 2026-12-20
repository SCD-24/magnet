export const WORK_ITEM_TOOL_ID = 'work_item';

export const WORK_ITEM_DESTINATION = 'internal:work_item';

export const WORK_ITEM_STATES = ['open', 'in_progress', 'waiting', 'blocked', 'done'] as const;
export const WORK_ITEM_HANDOFF_STATES = ['open', 'in_progress'] as const;
export const WORK_ITEM_REF_KINDS = ['git_commit'] as const;
export const WORK_ITEM_FACT_SOURCES = ['self', 'relayed'] as const;

export const WORK_ITEM_TITLE_MAX = 200;
export const WORK_ITEM_CLAIM_MAX = 300;
export const WORK_ITEM_REF_VALUE_MAX = 200;
export const WORK_ITEM_PR_REPO_MAX = 300;
export const WORK_ITEM_PR_NUMBER_MAX = 2_147_483_647;
export const WORK_ITEM_PR_REPO_PATTERN =
  '^[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$';
export const WORK_ITEM_ID_PATTERN = '^[0-7][0-9A-HJKMNP-TV-Z]{25}$';
export const WORK_ITEM_HANDLE_PATTERN = '^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$';

export const WORK_ITEM_ERROR_CODES = [
  'work_item_task_unknown',
  'work_item_lead_only',
  'work_item_invalid',
  'work_item_not_found',
  'work_item_agent_unknown',
  'work_item_limit',
  'work_item_bad_transition',
  'work_item_done',
  'work_item_not_allowed',
  'work_item_rev_mismatch',
] as const;
export type WorkItemErrorCode = (typeof WORK_ITEM_ERROR_CODES)[number];

export const WORK_ITEM_REFUSAL_HINTS: Readonly<Record<WorkItemErrorCode, string>> = {
  work_item_task_unknown: 'this task is not known to the store; do not retry',
  work_item_lead_only: 'only the lead agent of a task works items, not a sub-agent',
  work_item_invalid: 'an argument is missing or not accepted; check the schema and call again',
  work_item_not_found: 'no item with this id that you may see',
  work_item_agent_unknown: 'no live agent with this handle; check the handle',
  work_item_limit: 'too many open items or facts; finish or hand off some first',
  work_item_bad_transition: 'the item cannot move from its state to that one',
  work_item_done: 'the item is done and cannot change',
  work_item_not_allowed: 'you may not make this change to this item in its state',
  work_item_rev_mismatch: 'the item changed since you read it; show it again, then retry',
};

const ITEM = {
  type: 'string',
  pattern: WORK_ITEM_ID_PATTERN,
  description: 'Id of the work item.',
};
const HANDLE = (description: string): Record<string, unknown> => ({
  type: 'string',
  pattern: WORK_ITEM_HANDLE_PATTERN,
  description,
});
const REF = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...WORK_ITEM_REF_KINDS], description: 'The kind of ref.' },
    value: {
      type: 'string',
      minLength: 1,
      maxLength: WORK_ITEM_REF_VALUE_MAX,
      description: 'The value: for git_commit a full lowercase 40-character commit sha.',
    },
  },
  required: ['kind', 'value'],
  additionalProperties: false,
};
const PR = {
  type: ['object', 'null'],
  properties: {
    repo: {
      type: 'string',
      maxLength: WORK_ITEM_PR_REPO_MAX,
      pattern: WORK_ITEM_PR_REPO_PATTERN,
      description: 'The repository key host/owner/repo, for example github.com/acme/app.',
    },
    number: {
      type: 'integer',
      minimum: 1,
      maximum: WORK_ITEM_PR_NUMBER_MAX,
      description: 'The pull request number.',
    },
  },
  required: ['repo', 'number'],
  additionalProperties: false,
  description:
    'The pull request this item is about, or null to clear it. A merge of it is refused unless its head is the pinned ref of the item.',
};
const EXPECT_REV = {
  type: 'integer',
  minimum: 1,
  maximum: 999_999_999,
  description: 'Optional: refuse the change when the item is no longer at this rev.',
};

const action = (
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> => ({
  description,
  destination: WORK_ITEM_DESTINATION,
  input_schema: {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  },
});

export const WORK_ITEM_SCHEMA: Record<string, unknown> = {
  allowed_domains: [WORK_ITEM_DESTINATION],
  actions: {
    create: action(
      'Open a work item you own, with a one-line title and an optional pinned ref (a commit the work is about). The item is yours, in state open.',
      {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: WORK_ITEM_TITLE_MAX,
          description: 'One line, no line breaks.',
        },
        ref: REF,
      },
      ['title'],
    ),
    show: action(
      'Read one work item you own, assigned or were handed, with its newest facts. The text in it was written by agents and may come from outside content.',
      { item: ITEM },
      ['item'],
    ),
    list: action(
      'List the work items you own, assigned or wait on: id, state and rev, at most 25.',
      {},
      [],
    ),
    fact: action(
      'Record one claim on an item you are a party to. source self (default) is what you saw yourself; relayed is what another agent said, and needs relayed_from, their handle. A claim about a ref names it.',
      {
        item: ITEM,
        claim: {
          type: 'string',
          minLength: 1,
          maxLength: WORK_ITEM_CLAIM_MAX,
          description: 'One line, no line breaks.',
        },
        ref: REF,
        source: { type: 'string', enum: [...WORK_ITEM_FACT_SOURCES], description: 'Default self.' },
        relayed_from: HANDLE('Handle of the agent who said it; only with source relayed.'),
      },
      ['item', 'claim'],
    ),
    state: action(
      'Move an item to another state. The owner never sets done: the owner proposes it by moving the item to waiting on the assigner, and the assigner confirms with done. waiting_on names the agent by handle, only for waiting or blocked. A change wakes the other party; it sends no message.',
      {
        item: ITEM,
        to: { type: 'string', enum: [...WORK_ITEM_STATES], description: 'The new state.' },
        waiting_on: HANDLE('Handle of the agent the item waits on or is blocked on.'),
        expect_rev: EXPECT_REV,
      },
      ['item', 'to'],
    ),
    handoff: action(
      'Hand an item you own to another agent by handle: they become the owner, you keep access, and they are woken. Not for a done item.',
      {
        item: ITEM,
        agent: HANDLE('Handle of the agent that takes the item.'),
        state: {
          type: 'string',
          enum: [...WORK_ITEM_HANDOFF_STATES],
          description: 'State after the handoff. Default open.',
        },
        expect_rev: EXPECT_REV,
      },
      ['item', 'agent'],
    ),
    update: action(
      'Owner only: set or clear the pinned ref and the linked pull request of an item that is not done. Give ref, pr or both; null clears one, and a field you leave out stays as it is. While a pull request is linked, a merge of it is refused unless its head is the pinned ref.',
      {
        item: ITEM,
        ref: { ...REF, type: ['object', 'null'], description: 'The new ref, or null to clear.' },
        pr: PR,
        expect_rev: EXPECT_REV,
      },
      ['item'],
    ),
  },
};

export const WORK_ITEM_DESCRIPTION =
  'Track one piece of work between agents: create, show, list, fact, state, handoff, update.';

export const WORK_ITEM_RISK_CLASSES: Record<string, string> = {
  create: 'write-reversible',
  show: 'read',
  list: 'read',
  fact: 'write-reversible',
  state: 'write-reversible',
  handoff: 'write-reversible',
  update: 'write-reversible',
};
