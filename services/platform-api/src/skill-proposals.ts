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

export const PROPOSALS_PATH = '/v1/me/skill-proposals';
export const PROPOSAL_PATH = /^\/v1\/me\/skill-proposals\/([^/]+)$/;
export const PROPOSAL_DECIDE_PATH = /^\/v1\/me\/skill-proposals\/([^/]+)\/(accept|reject)$/;
export const SKILL_WIDEN_PATH = /^\/v1\/me\/skills\/([^/]+)\/widen$/;
export const REVIEW_SUMMARY_PATH = '/v1/me/review/summary';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const UTF8_MAX_BYTES = 6;
const ENVELOPE_BYTES = 256;
const MAX_BODY_BYTES =
  (SKILL_NAME_MAX + SKILL_DESCRIPTION_MAX + SKILL_INSTRUCTIONS_MAX) * UTF8_MAX_BYTES +
  ENVELOPE_BYTES;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const BASE = 'http://localhost';

interface Ctx {
  deps: SkillsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

export type AcceptRefusal =
  'not_found' | 'already_decided' | 'base_changed' | 'skill_gone' | 'key_taken' | 'skill_limit';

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
      } catch {}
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
  if (made === 'reserved') throw new AcceptRefused('key_taken');
  if (typeof made === 'string') throw new AcceptRefused('key_taken');
}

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
  if (!widened && builtinSkill(key) === undefined) return unknownSkill(c.res);
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

async function summaryRoute(c: Ctx): Promise<void> {
  const hidden = hiddenSkillKeys(c.deps);
  const pending = await inUser(c, (client) => countProposals(client, 'pending', hidden));
  const body: ReviewSummary = { pending_count: pending };
  sendJson(c.res, HTTP_OK, body);
}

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
