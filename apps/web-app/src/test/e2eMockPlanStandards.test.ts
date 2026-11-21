/**
 * Guards the standards route of the Playwright mock server against drifting from the contract:
 * the seeded open plan has no repository file, and the decide route answers like platform-api.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PlanDetail } from '@magnet/api-contract/plan-view';
import { ORIGIN } from '../../e2e/mock/http.js';
import { handlePlanStandards } from '../../e2e/mock/planStandards.js';
import { OPEN_PLAN_ID, handlePlans, resetPlans, seedPlans } from '../../e2e/mock/plans.js';

const PLAN_PATH = `/v1/plans/${OPEN_PLAN_ID}`;
const DECIDE_PATH = `${PLAN_PATH}/standards/decide`;
const SHA = 'e'.repeat(64);
const OTHER_SHA = 'f'.repeat(64);

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/** Sends a request to the handler; resolves with the recorded status and JSON body. */
function send(method: string, path: string, body?: unknown, handler: Handler = handlePlans) {
  return new Promise<{ status: number; body: unknown }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => resolve({ status, body: chunk ? JSON.parse(chunk) : undefined }),
    };
    const req = Object.assign([Buffer.from(JSON.stringify(body ?? {}))], { method });
    const url = new URL(`${ORIGIN}${path}`);
    const handled = handler(req as never, res as unknown as ServerResponse, url);
    expect(handled).toBe(true);
  });
}

/** A plan whose repository file waits, served by the standards handler alone. */
function waitingPlan() {
  const repo = { sha256: SHA, state: 'pending' as const, loosens: [], updated_at: 'now' };
  const plan = { standards: { merged: null, repo } };
  const handler = handlePlanStandards(
    (id) => (id === 'p1' ? plan : undefined),
    (found) => found,
  );
  return { plan, handler };
}

beforeEach(() => {
  resetPlans();
  seedPlans();
});

describe('the standards of the seeded open plan', () => {
  it('has no repository file and parses with the contract', async () => {
    const detail = PlanDetail.parse((await send('GET', PLAN_PATH)).body);
    expect(detail.standards).toBeNull();
  });

  it('answers 404 standards_none to a decision, and 404 plan_not_found for an unknown plan', async () => {
    const none = await send('POST', DECIDE_PATH, { sha256: SHA, approve: true });
    expect(none).toEqual({ status: 404, body: { code: 'standards_none' } });
    const unknown = await send('POST', '/v1/plans/unknown/standards/decide', {
      sha256: SHA,
      approve: true,
    });
    expect(unknown).toEqual({ status: 404, body: { code: 'plan_not_found' } });
    expect((await send('POST', DECIDE_PATH, { sha256: 'short', approve: true })).status).toBe(422);
  });
});

describe('POST /v1/plans/:id/standards/decide', () => {
  it.each([
    [true, 'applied'],
    [false, 'rejected'],
  ])('with approve %s sets the state %s and answers the plan', async (approve, state) => {
    const { plan, handler } = waitingPlan();
    const answered = await send(
      'POST',
      '/v1/plans/p1/standards/decide',
      { sha256: SHA, approve },
      handler,
    );
    expect(answered.status).toBe(200);
    expect(answered.body).toEqual(plan);
    expect(plan.standards.repo.state).toBe(state);
  });

  it('refuses another hash with 409 standards_changed and changes nothing', async () => {
    const { plan, handler } = waitingPlan();
    const path = '/v1/plans/p1/standards/decide';
    const stale = await send('POST', path, { sha256: OTHER_SHA, approve: true }, handler);
    expect(stale).toEqual({ status: 409, body: { code: 'standards_changed' } });
    expect(plan.standards.repo.state).toBe('pending');
  });
});
