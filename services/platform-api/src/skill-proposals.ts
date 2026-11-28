import type { IncomingMessage, ServerResponse } from 'node:http';
import { SkillProposalAccept, SkillProposalListStatus } from '@magnet/api-contract';
import type { ReviewSummary, SkillProposal, SkillProposalList } from '@magnet/api-contract';
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_INSTRUCTIONS_MAX,
  SKILL_NAME_MAX,
  builtinSkill,
} from '@magnet/api-contract/skills';
import type { Skill, SkillBody } from '@magnet/api-contract/skills';
import {
  countProposals,
  decideProposal,
  getProposal,
  listProposals,
  skillBaseHash,
  userSkills,
  withUserContext,
} from '@magnet/db';
import type { ProposalRow } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { hiddenSkillKeys, isHiddenSkill, visibleSkills } from './skill-defaults.js';
import {
  createCustom,
  lockSkills,
  saveOverride,
  updateCustom,
  widenSkill,
} from './skills-store.js';
import type { SkillsDeps } from './skills.js';

/** Path of the proposal list (GET; `?status=pending|all`). */
export const PROPOSALS_PATH = '/v1/me/skill-proposals';
/** Path of one proposal (GET); capture 1 is the proposal id. */
export const PROPOSAL_PATH = /^\/v1\/me\/skill-proposals\/([^/]+)$/;
/** Path of deciding one proposal (POST); captures: proposal id, `accept` or `reject`. */
export const PROPOSAL_DECIDE_PATH = /^\/v1\/me\/skill-proposals\/([^/]+)\/(accept|reject)$/;
/** Path of making a skill reach every agent (POST); capture 1 is the skill key. */
export const SKILL_WIDEN_PATH = /^\/v1\/me\/skills\/([^/]+)\/widen$/;
/** Path of the review badge counts (GET). */
export const REVIEW_SUMMARY_PATH = '/v1/me/review/summary';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
/** Longest JSON encoding of one character: a six-byte `\uXXXX` escape. */
const UTF8_MAX_BYTES = 6;
/** Room for the JSON braces, the keys and escapes' overhead. */
const ENVELOPE_BYTES = 256;
/** Bytes of an accept body holding the longest texts. */
const MAX_BODY_BYTES =
  (SKILL_NAME_MAX + SKILL_DESCRIPTION_MAX + SKILL_INSTRUCTIONS_MAX) * UTF8_MAX_BYTES +
  ENVELOPE_BYTES;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const BASE = 'http://localhost';

/** One request to a proposal route. */
interface Ctx {
  deps: SkillsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/** Why an accept was refused. */
export type AcceptRefusal =
  'not_found' | 'already_decided' | 'base_changed' | 'skill_gone' | 'key_taken' | 'skill_limit';

/** Thrown inside the accept transaction so nothing it wrote is committed. */
export class AcceptRefused extends Error {
  constructor(readonly reason: AcceptRefusal) {
    super(reason);
  }
}

const REFUSALS: Record<AcceptRefusal, [number, string]> = {
  not_found: [HTTP_NOT_FOUND, 'proposal not found'],
  already_decided: [HTTP_CONFLICT, 'the proposal was already decided'],
  base_changed: [HTTP_CONFLICT, 'the skill changed since the proposal was drafted'],
  skill_gone: [HTTP_CONFLICT, 'the skill no longer exists'],
  key_taken: [HTTP_CONFLICT, 'a skill with this key exists'],
  skill_limit: [HTTP_CONFLICT, 'too many custom skills'],
};

/**
 * Whether a request is one of the proposal review routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSkillProposalsRoute(method: string | undefined, path: string): boolean {
  if (path === PROPOSALS_PATH || path === REVIEW_SUMMARY_PATH || PROPOSAL_PATH.test(path)) {
    return method === 'GET';
  }
  return (PROPOSAL_DECIDE_PATH.test(path) || SKILL_WIDEN_PATH.test(path)) && method === 'POST';
}

function toWire(row: ProposalRow, skills: readonly Skill[], agentName?: string): SkillProposal {
  const now = skills.find((s) => s.key === row.key);
  return {
    id: row.id,
    agent_id: row.agentId,
    ...(agentName === undefined ? {} : { agent_name: agentName }),
    task_id: row.taskId,
    key: row.key,
    kind: row.kind,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    base_hash: row.baseHash,
    from_outside_content: row.fromOutsideContent,
    status: row.status,
    created_at: row.createdAt.toISOString(),
    current:
      now === undefined
        ? null
        : { instructions: now.instructions, name: now.name, description: now.description },
  };
}

function sendRefusal(res: ServerResponse, reason: AcceptRefusal): void {
  const [status, message] = REFUSALS[reason];
  sendError(res, status, reason, message);
}

function inUser<T>(c: Ctx, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(c.deps.pool, c.userId, fn);
}

/** The names of the agents the registry knows for the caller; an unknown one is left out. */
async function agentNames(c: Ctx, ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  await Promise.all(
    [...new Set(ids)].map(async (agentId) => {
      try {
        const agent = await c.deps.agents.getAgent({
          userId: c.userId,
          agentId,
          includeArchived: true,
        });
        if (agent.name !== '') names.set(agentId, agent.name);
      } catch {
        // The name is optional: a missing agent or a registry failure leaves it out.
      }
    }),
  );
  return names;
}

async function listRoute(c: Ctx): Promise<void> {
  const raw = new URL(c.req.url ?? '/', BASE).searchParams.get('status') ?? 'pending';
  const status = SkillProposalListStatus.safeParse(raw);
  if (!status.success) {
    return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_query', 'invalid query: status');
  }
  const filter = status.data === 'all' ? {} : { status: 'pending' as const };
  const [rows, skills] = await inUser(c, async (client) => {
    return [await listProposals(client, filter), await userSkills(client, c.userId)] as const;
  });
  const shown = visibleSkills(c.deps, rows);
  const names = await agentNames(
    c,
    shown.map((r) => r.agentId),
  );
  const body: SkillProposalList = {
    proposals: [...shown].reverse().map((r) => toWire(r, skills, names.get(r.agentId))),
  };
  sendJson(c.res, HTTP_OK, body);
}

/** Answer one proposal with the approved texts of its skill now. */
async function sendProposal(c: Ctx, row: ProposalRow, skills: readonly Skill[]): Promise<void> {
  const names = await agentNames(c, [row.agentId]);
  sendJson(c.res, HTTP_OK, toWire(row, skills, names.get(row.agentId)));
}

async function getRoute(c: Ctx, id: string): Promise<void> {
  if (!ULID.test(id)) return sendRefusal(c.res, 'not_found');
  const [row, skills] = await inUser(c, async (client) => {
    return [await getProposal(client, id), await userSkills(client, c.userId)] as const;
  });
  if (row === null || isHiddenSkill(c.deps, row.key)) return sendRefusal(c.res, 'not_found');
  await sendProposal(c, row, skills);
}

/** Apply a kind `update` proposal through the user edit path, if its base is still the head. */
async function applyUpdate(
  client: pg.PoolClient,
  userId: string,
  p: ProposalRow,
  now: Skill | undefined,
  body: SkillBody,
): Promise<void> {
  if (now === undefined) throw new AcceptRefused('skill_gone');
  if (p.baseHash !== skillBaseHash(now.instructions)) throw new AcceptRefused('base_changed');
  const def = builtinSkill(p.key);
  const saved =
    def === undefined
      ? await updateCustom(client, userId, p.key, body, 'user', p.id)
      : await saveOverride(client, userId, def, body, 'user', p.id);
  if (saved === undefined) throw new AcceptRefused('skill_gone');
}

/** Apply a kind `new` proposal through the user create path, scoped to the proposing agent. */
async function applyNew(
  client: pg.PoolClient,
  userId: string,
  p: ProposalRow,
  now: Skill | undefined,
  body: SkillBody,
): Promise<void> {
  if (now !== undefined) throw new AcceptRefused('key_taken');
  const made = await createCustom(client, userId, body, {
    id: p.id,
    key: p.key,
    agentId: p.agentId,
  });
  if (made === 'limit') throw new AcceptRefused('skill_limit');
  // A key reserved for a built-in skill is refused before anything is written.
  if (made === 'reserved') throw new AcceptRefused('key_taken');
  // An invalid key cannot be filed (the table CHECK), so both refusals mean the key is taken.
  if (typeof made === 'string') throw new AcceptRefused('key_taken');
}

/**
 * Accept a pending proposal in one transaction under the per-user skills lock: the texts (the
 * user's edits over the proposal's) go through the same store path as a user edit, which appends
 * an `agent_proposal` version naming the proposal, then the proposal is marked accepted. Throws
 * {@link AcceptRefused} for a refusal, so the caller's transaction rolls back.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant ULID.
 * @param id - proposal ULID.
 * @param edits - the user's edited texts.
 * @param deps - the flag that hides skill keys; a proposal for a hidden key is `not_found`.
 * @returns the accepted proposal.
 */
export async function acceptProposal(
  client: pg.PoolClient,
  userId: string,
  id: string,
  edits: SkillProposalAccept,
  deps: Pick<SkillsDeps, 'nativeDevelopment'> = {},
): Promise<ProposalRow> {
  await lockSkills(client, userId);
  const p = await getProposal(client, id);
  if (p === null || isHiddenSkill(deps, p.key)) throw new AcceptRefused('not_found');
  if (p.status !== 'pending') throw new AcceptRefused('already_decided');
  const body: SkillBody = {
    name: edits.name ?? p.name,
    description: edits.description ?? p.description,
    instructions: edits.instructions ?? p.instructions,
  };
  const now = (await userSkills(client, userId)).find((s) => s.key === p.key);
  if (p.kind === 'update') await applyUpdate(client, userId, p, now, body);
  else await applyNew(client, userId, p, now, body);
  const decided = await decideProposal(client, id, 'accepted');
  if (decided === null) throw new AcceptRefused('already_decided');
  return decided;
}

/** The validated accept body (none sent: no edits), or undefined after answering 400 / 413. */
async function parseAccept(c: Ctx): Promise<SkillProposalAccept | undefined> {
  if (c.req.headers['content-length'] === '0') return {};
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = SkillProposalAccept.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.flatMap((i) => i.path.map(String)))];
  const detail = fields.length > 0 ? fields.join(', ') : 'body';
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

async function acceptRoute(c: Ctx, id: string): Promise<void> {
  if (!ULID.test(id)) return sendRefusal(c.res, 'not_found');
  const edits = await parseAccept(c);
  if (edits === undefined) return;
  try {
    const [row, skills] = await inUser(c, async (client) => {
      const accepted = await acceptProposal(client, c.userId, id, edits, c.deps);
      return [accepted, await userSkills(client, c.userId)] as const;
    });
    await sendProposal(c, row, skills);
  } catch (err) {
    if (err instanceof AcceptRefused) return sendRefusal(c.res, err.reason);
    throw err;
  }
}

/** Reject a pending proposal under the per-user skills lock, or say why it was not. */
async function rejectProposal(
  c: Ctx,
  client: pg.PoolClient,
  id: string,
): Promise<ProposalRow | 'not_found' | 'already_decided'> {
  await lockSkills(client, c.userId);
  const p = await getProposal(client, id);
  if (p === null || isHiddenSkill(c.deps, p.key)) return 'not_found';
  return (await decideProposal(client, id, 'rejected')) ?? 'already_decided';
}

async function rejectRoute(c: Ctx, id: string): Promise<void> {
  if (!ULID.test(id)) return sendRefusal(c.res, 'not_found');
  const [outcome, skills] = await inUser(c, async (client) => {
    const rejected = await rejectProposal(c, client, id);
    return [rejected, await userSkills(client, c.userId)] as const;
  });
  if (typeof outcome === 'string') return sendRefusal(c.res, outcome);
  await sendProposal(c, outcome, skills);
}

function unknownSkill(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'unknown_skill', 'unknown skill');
}

async function widenRoute(c: Ctx, key: string): Promise<void> {
  if (isHiddenSkill(c.deps, key)) return unknownSkill(c.res);
  const widened = await inUser(c, (client) => widenSkill(client, c.userId, key));
  // A built-in without an override has no row and already reaches every agent.
  if (!widened && builtinSkill(key) === undefined) return unknownSkill(c.res);
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function summaryRoute(c: Ctx): Promise<void> {
  const hidden = hiddenSkillKeys(c.deps);
  const pending = await inUser(c, (client) => countProposals(client, 'pending', hidden));
  const body: ReviewSummary = { pending_count: pending };
  sendJson(c.res, HTTP_OK, body);
}

/**
 * Handle the proposal review routes, all for the signed-in user under RLS (another user's id is
 * 404): `GET /v1/me/skill-proposals?status=pending|all` (newest first), `GET
 * /v1/me/skill-proposals/:id`, `POST /v1/me/skill-proposals/:id/accept` (optional edited
 * `{name, description, instructions}`), `POST /v1/me/skill-proposals/:id/reject`, `POST
 * /v1/me/skills/:key/widen` (the skill reaches every agent) and `GET /v1/me/review/summary`.
 * A hidden skill key, or a proposal for one, is answered as an unknown one and is not counted.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no proposal route matches.
 */
export function dispatchSkillProposals(
  deps: SkillsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSkillProposalsRoute(req.method, path)) return null;
  const c = { deps, userId, req, res };
  if (path === PROPOSALS_PATH) return listRoute(c);
  if (path === REVIEW_SUMMARY_PATH) return summaryRoute(c);
  const widenKey = SKILL_WIDEN_PATH.exec(path)?.[1];
  if (widenKey !== undefined) return widenRoute(c, widenKey);
  const [, id, decision] = PROPOSAL_DECIDE_PATH.exec(path) ?? [];
  if (id === undefined) return getRoute(c, PROPOSAL_PATH.exec(path)?.[1] ?? '');
  return decision === 'accept' ? acceptRoute(c, id) : rejectRoute(c, id);
}
