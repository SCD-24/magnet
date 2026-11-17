import { BUILTIN_SKILLS, skillRequirementKey } from '@magnet/api-contract/skills';
import { missingRequirements } from '@magnet/db';
import { REVIEWER_NAME, REVIEWER_TOOL_ACTIONS, REVIEW_SKILL_KEY } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { buildReviewHeader } from './review-header.js';
import { subAgentExists } from './sub-agent-insert.js';
import { SKILLS_READ_ACTION, SKILLS_TOOL_ID, rejected } from './sub-agent-types.js';
import type { Parent, SubAgentDeps } from './sub-agent-types.js';

const LEAD_ONLY = 'review: only the lead can start a review';

const UNKNOWN_REVIEW = 'review: unknown review';

const NEEDS_PLAN_ACTIONS = 'review: this agent needs the plan actions show and record_review';

/** The refusal of a review that is not (or no longer) waiting for its reviewer. */
export const REVIEW_NOT_WAITING = 'review: this review is not waiting to start';

/** Tool id of the plan tool and the two actions of it every reviewer needs. */
const PLAN_TOOL_ID = 'plan';
const PLAN_ACTIONS = ['show', 'record_review'];

/** SQLSTATE of a RAISE EXCEPTION, and the plan error code of a review in the wrong state. */
const RAISED = 'P0001';
const REVIEW_STATE_CODE = 'plan_review_state';

/** The review skill key as a plain string, to compare with any skill key. */
const REVIEW_SKILL: string = REVIEW_SKILL_KEY;

const SELECT_REVIEW = `SELECT r.plan_id, r.status, r.commit_sha, r.base_sha, r.context,
    r.tainted AS review_tainted, p.agent_id, p.repo_label, p.repo_key, p.goal,
    p.tainted AS plan_tainted
  FROM runtime.plan_review r JOIN runtime.plan p ON p.id = r.plan_id AND p.user_id = r.user_id
  WHERE r.id = $1`;

const SELECT_TASKS = `SELECT id, title, done_when, tainted FROM runtime.plan_task
  WHERE plan_id = $1 ORDER BY wave, position, id`;

interface ReviewRow {
  plan_id: string;
  status: string;
  commit_sha: string;
  base_sha: string;
  context: string;
  review_tainted: boolean;
  agent_id: string;
  repo_label: string;
  repo_key: string;
  goal: string;
  plan_tainted: boolean;
}

interface TaskRow {
  id: string;
  title: string;
  done_when: string;
  tainted: boolean;
}

/** The facts of a review that travel from the checks to the insert. */
export interface ReviewFacts {
  reviewId: string;
  /** The plan under review; stored as the reviewer row's plan. */
  planId: string;
  /** True when the plan row, the review row or any task row of the header is tainted. */
  tainted: boolean;
}

/** What the checks hand over: the lead, the skill keys of its agent and its effective grants. */
export interface ReviewParent {
  parent: Parent;
  skills: Set<string>;
  grants: Map<string, Set<string>>;
}

/** The spawn call of a review, built by the runtime, with the facts of its review. */
export interface ReviewCall {
  call: SpawnToolInput;
  review: ReviewFacts;
}

/** The review and its plan, or undefined when the caller may not start a reviewer for it. */
async function readReview(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
): Promise<ReviewRow | undefined> {
  const reviewId = input.review?.reviewId;
  if (typeof reviewId !== 'string' || input.requestId !== reviewId) return undefined;
  const row = (await c.query<ReviewRow>(SELECT_REVIEW, [reviewId])).rows[0];
  return row === undefined || row.agent_id !== input.parentAgentId ? undefined : row;
}

/**
 * Whether the review may get its reviewer now: it is requested, or it is running and this
 * request already made the reviewer (an activity retry after the insert).
 */
async function waiting(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
  status: string,
): Promise<boolean> {
  if (status === 'requested') return true;
  return status === 'running' && (await subAgentExists(c, input));
}

/** The reviewer's fixed tools, cut down to the actions the lead holds. */
function reviewerTools(grants: Map<string, Set<string>>): SpawnToolInput['tools'] {
  return REVIEWER_TOOL_ACTIONS.flatMap((t) => {
    const have = grants.get(t.tool_id);
    const actions = t.actions.filter((a) => have?.has(a) === true);
    return actions.length === 0 ? [] : [{ tool_id: t.tool_id, actions }];
  });
}

function holds(tools: SpawnToolInput['tools'], toolId: string, action: string): boolean {
  return tools.some((t) => t.tool_id === toolId && t.actions.includes(action));
}

/**
 * The review skill, only when the lead's agent has it, the reviewer can read skills and holds
 * every tool action the built-in skill requires; otherwise none. Never a reason to refuse.
 */
function reviewerSkills(skills: Set<string>, tools: SpawnToolInput['tools']): string[] {
  if (!skills.has(REVIEW_SKILL) || !holds(tools, SKILLS_TOOL_ID, SKILLS_READ_ACTION)) return [];
  const requires = BUILTIN_SKILLS.find((s) => s.key === REVIEW_SKILL)?.requires ?? [];
  const granted = new Set(
    tools.flatMap((t) => t.actions.map((a) => skillRequirementKey(t.tool_id, a))),
  );
  return missingRequirements(requires, granted).length > 0 ? [] : [REVIEW_SKILL];
}

/** The fixed header of the review: the rules, then the plan facts in their data block. */
function headerOf(row: ReviewRow, tasks: TaskRow[]): string {
  return buildReviewHeader({
    ...{ planId: row.plan_id, repoLabel: row.repo_label, repoKey: row.repo_key },
    ...{ baseSha: row.base_sha, commitSha: row.commit_sha, goal: row.goal, context: row.context },
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, doneWhen: t.done_when })),
  });
}

/**
 * The spawn call the runtime uses for a plan review, or why the review gets no reviewer. Nothing
 * of the call comes from the model: the name, the header, the tools and the skills are fixed
 * here from the review row, its plan and the lead's grants. Row-level security keeps the reads to
 * the user; the plan must belong to the spawning agent and the request id must be the review id.
 * @param c - a client inside the user's withUserContext.
 * @param _deps - the prepare dependencies (not read).
 * @param input - the prepare input, with `review` set.
 * @param loaded - the lead, the skill keys of its agent and its effective grants.
 * @returns the call and the review facts, or the refusal text.
 */
export async function reviewCall(
  c: pg.PoolClient,
  _deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  loaded: ReviewParent,
): Promise<ReviewCall | string> {
  if (loaded.parent.sub !== undefined) return LEAD_ONLY;
  const row = await readReview(c, input);
  if (row === undefined) return UNKNOWN_REVIEW;
  if (!(await waiting(c, input, row.status))) return REVIEW_NOT_WAITING;
  const tools = reviewerTools(loaded.grants);
  if (!PLAN_ACTIONS.every((a) => holds(tools, PLAN_TOOL_ID, a))) return NEEDS_PLAN_ACTIONS;
  const tasks = (await c.query<TaskRow>(SELECT_TASKS, [row.plan_id])).rows;
  const skills = reviewerSkills(loaded.skills, tools);
  const tainted = row.plan_tainted || row.review_tainted || tasks.some((t) => t.tainted);
  return {
    call: {
      ...{ name: REVIEWER_NAME, brief: headerOf(row, tasks), tools, skills },
      ...{ complexity: 'high', preload_skills: skills.length > 0 },
    },
    review: { reviewId: input.requestId, planId: row.plan_id, tainted },
  };
}

/**
 * The result of an insert transaction that ended because the review left the requested state
 * between the checks and the start mark (`plan_review_state` of runtime.plan_review_started).
 * @param error - what the transaction threw.
 * @returns the rejected result.
 * @throws the error itself when it is anything else.
 */
export function reviewStartRefusal(error: unknown): PrepareSubAgentResult {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (e?.code === RAISED && e.message === REVIEW_STATE_CODE) return rejected(REVIEW_NOT_WAITING);
  throw error;
}
