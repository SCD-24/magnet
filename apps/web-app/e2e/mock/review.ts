import {
  SkillProposalAccept,
  type SkillProposal,
  type SkillProposalAccept as Edits,
} from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_A_ID } from './ids.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';

const LIST_PATH = '/v1/me/skill-proposals';
const SUMMARY_PATH = '/v1/me/review/summary';
const ONE_PATH = /^\/v1\/me\/skill-proposals\/([^/]+)$/;
const DECIDE_PATH = /^\/v1\/me\/skill-proposals\/([^/]+)\/(accept|reject)$/;

/** The proposals, oldest first. */
let proposals: SkillProposal[] = [];

/** Forgets every proposal. */
export function resetReview(): void {
  proposals = [];
}

/** Adds a pending proposal from agent A that drafts a new skill. */
export function seedProposal(): SkillProposal {
  const proposal: SkillProposal = {
    id: `e2e-proposal-${proposals.length + 1}`,
    agent_id: AGENT_A_ID,
    agent_name: 'Agent A',
    task_id: 'e2e-task-1',
    key: 'release-notes',
    kind: 'new',
    name: 'Release notes',
    description: 'Write the release notes.',
    instructions: 'List every change.\nLink https://example.com/notes',
    base_hash: null,
    from_outside_content: false,
    status: 'pending',
    created_at: new Date().toISOString(),
    current: null,
  };
  proposals.push(proposal);
  return proposal;
}

function pending(): SkillProposal[] {
  return proposals.filter((p) => p.status === 'pending');
}

/** The edits in the body, `{}` for an empty body, or undefined when it does not match. */
async function parseEdits(req: IncomingMessage): Promise<Edits | undefined> {
  try {
    const raw = await readBody(req);
    const parsed = SkillProposalAccept.safeParse(raw === '' ? {} : JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function decide(
  req: IncomingMessage,
  res: ServerResponse,
  found: SkillProposal,
  action: string,
): Promise<void> {
  const edits = action === 'accept' ? await parseEdits(req) : {};
  if (!edits) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  if (found.status !== 'pending')
    return sendJson(res, STATUS_CONFLICT, { code: 'already_decided' });
  const status = action === 'accept' ? 'accepted' : 'rejected';
  const decided: SkillProposal = { ...found, ...edits, status };
  proposals = proposals.map((p) => (p.id === found.id ? decided : p));
  sendJson(res, STATUS_OK, decided);
}

/** Serves POST /v1/me/skill-proposals/:id/accept and /reject. */
function handleDecide(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const hit = DECIDE_PATH.exec(pathname);
  if (!hit || req.method !== 'POST') return false;
  const [, raw, action] = hit as unknown as [string, string, string];
  const found = proposals.find((p) => p.id === decodeURIComponent(raw));
  if (!found) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else void decide(req, res, found, action);
  return true;
}

/** Serves GET /v1/me/skill-proposals/:id. */
function handleOne(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  const hit = ONE_PATH.exec(pathname);
  if (!hit || req.method !== 'GET') return false;
  const found = proposals.find((p) => p.id === decodeURIComponent(hit[1] as string));
  if (found) sendJson(res, STATUS_OK, found);
  else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  return true;
}

/**
 * Serves the skill proposal review like platform-api: GET /v1/me/skill-proposals (newest first,
 * `?status=pending|all`), GET .../:id, POST .../:id/accept (optional edits) and /reject (409
 * `already_decided` once decided), and GET /v1/me/review/summary.
 * @param req - the request.
 * @param res - the response.
 * @param url - the request URL.
 * @returns true when the route belongs to the review.
 */
export function handleReview(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const { pathname } = url;
  if (pathname === SUMMARY_PATH && req.method === 'GET') {
    sendJson(res, STATUS_OK, { pending_count: pending().length });
    return true;
  }
  if (pathname === LIST_PATH && req.method === 'GET') {
    const all = url.searchParams.get('status') === 'all';
    sendJson(res, STATUS_OK, { proposals: [...(all ? proposals : pending())].reverse() });
    return true;
  }
  return handleDecide(req, res, pathname) || handleOne(req, res, pathname);
}
