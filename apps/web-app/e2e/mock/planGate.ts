import {
  AckGateBody,
  SetDevGateBody,
  type DevGateView,
  type PlanGateView,
} from '@magnet/api-contract/plan-view';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FIXED_TIME } from './ids.js';
import {
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';

const ACK_PATH = /^\/v1\/plans\/([^/]+)\/gate\/acknowledge$/;
const DEV_GATE_PATH = /^\/v1\/agents\/([^/]+)\/dev-gate$/;
const STATUS_FORBIDDEN = 403;
const STATUS_UNPROCESSABLE = 422;
const COMMIT_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const BASE_SHA = '0123456789abcdef0123456789abcdef01234567';

/** The plan a route names, as far as the gate routes read and change it. */
export interface GatePlan {
  agent_id: string;
  gate?: PlanGateView | null | undefined;
  dev_gate?: DevGateView | undefined;
}

/** Finds a plan by id. */
export type FindGatePlan = (planId: string) => GatePlan | undefined;
/** The plans of one agent. */
export type GatePlansOf = (agentId: string) => GatePlan[];

/**
 * A fresh gate of the seeded open plan: it waits for the user because the change touches a file
 * that defines the checks, with the gate switches off.
 * @returns the gate and the gate switches.
 */
export function gateFixture(): { gate: PlanGateView; dev_gate: DevGateView } {
  return {
    gate: {
      commit_sha: COMMIT_SHA,
      state: 'needs_ack',
      required: true,
      remote_base_sha: BASE_SHA,
      clauses: [
        { id: 'tasks', ok: true, detail: 'Every task is done.' },
        { id: 'checks', ok: true, detail: 'The approved commands passed on this commit.' },
        { id: 'check_files', ok: false, detail: 'A file that defines the checks changed.' },
      ],
      check_files: ['package.json', 'scripts/test.sh'],
      computed_at: FIXED_TIME,
      acked_at: null,
    },
    dev_gate: { require_gate: true, force_with_lease: false },
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse(await readBody(req)) as unknown;
  } catch {
    return undefined;
  }
}

/** Acknowledges the gate of the commit named; 409 gate_not_waiting or gate_changed. */
async function acknowledge(req: IncomingMessage, res: ServerResponse, plan?: GatePlan) {
  const body = AckGateBody.safeParse(await readJson(req));
  if (!plan) return sendJson(res, STATUS_NOT_FOUND, { code: 'plan_not_found' });
  if (!body.success) return sendJson(res, STATUS_UNPROCESSABLE, { code: 'invalid_body' });
  const { gate } = plan;
  if (!gate || gate.state !== 'needs_ack') {
    return sendJson(res, STATUS_CONFLICT, { code: 'gate_not_waiting' });
  }
  if (gate.commit_sha !== body.data.commit) {
    return sendJson(res, STATUS_CONFLICT, { code: 'gate_changed' });
  }
  plan.gate = { ...gate, state: 'passed', acked_at: FIXED_TIME };
  sendJson(res, STATUS_OK, { state: 'passed', commit: gate.commit_sha, acked_at: FIXED_TIME });
}

/** The agent's switches: both off when none of its plans carries them. */
function switchesOf(plans: GatePlan[]): DevGateView {
  return (
    plans.find((plan) => plan.dev_gate)?.dev_gate ?? {
      require_gate: false,
      force_with_lease: false,
    }
  );
}

/** Changes the agent's switches; switching require_gate off answers 403 step_up_required. */
async function setSwitches(req: IncomingMessage, res: ServerResponse, plans: GatePlan[]) {
  const body = SetDevGateBody.safeParse(await readJson(req));
  if (!body.success) return sendJson(res, STATUS_UNPROCESSABLE, { code: 'invalid_body' });
  const now = switchesOf(plans);
  if (body.data.require_gate === false && now.require_gate) {
    return sendJson(res, STATUS_FORBIDDEN, { code: 'step_up_required' });
  }
  const next: DevGateView = {
    require_gate: body.data.require_gate ?? now.require_gate,
    force_with_lease: body.data.force_with_lease ?? now.force_with_lease,
  };
  for (const plan of plans) plan.dev_gate = next;
  sendJson(res, STATUS_OK, next);
}

/**
 * Serves the gate routes like platform-api: POST /v1/plans/:id/gate/acknowledge {commit} (200
 * {state, commit, acked_at} and the plan's gate passes; 404 plan_not_found; 409 gate_not_waiting
 * or gate_changed; 422 invalid_body) and GET and PUT /v1/agents/:id/dev-gate (200
 * {require_gate, force_with_lease}; a PUT that switches require_gate off answers 403
 * step_up_required, since the mock has no step-up; 422 invalid_body).
 * @param find - finds a plan by id.
 * @param plansOf - the plans of an agent.
 * @returns a handler that is true when the route belongs to the gate.
 */
export function handlePlanGate(find: FindGatePlan, plansOf: GatePlansOf): Handler {
  return (req, res, url) => {
    const ack = req.method === 'POST' ? ACK_PATH.exec(url.pathname) : null;
    if (ack) {
      void acknowledge(req, res, find(decodeURIComponent(ack[1] as string)));
      return true;
    }
    const agent = DEV_GATE_PATH.exec(url.pathname);
    if (!agent || (req.method !== 'GET' && req.method !== 'PUT')) return false;
    const plans = plansOf(decodeURIComponent(agent[1] as string));
    if (req.method === 'GET') sendJson(res, STATUS_OK, switchesOf(plans));
    else void setSwitches(req, res, plans);
    return true;
  };
}
