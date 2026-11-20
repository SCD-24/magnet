/**
 * Guards the gate routes of the Playwright mock server against drifting from the contract: the
 * seeded open plan carries a gate that waits for the user, and the three routes answer like
 * platform-api.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DevGateView, PlanDetail } from '@magnet/api-contract/plan-view';
import { AGENT_A_ID } from '../../e2e/mock/ids.js';
import { ORIGIN } from '../../e2e/mock/http.js';
import { OPEN_PLAN_ID, handlePlans, resetPlans, seedPlans } from '../../e2e/mock/plans.js';

const PLAN_PATH = `/v1/plans/${OPEN_PLAN_ID}`;
const ACK_PATH = `${PLAN_PATH}/gate/acknowledge`;
const GATE_PATH = `/v1/agents/${AGENT_A_ID}/dev-gate`;

/** Sends a request to the plans handler; resolves with the recorded status and JSON body. */
function send(method: string, path: string, body?: unknown) {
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
    const handled = handlePlans(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      url,
    );
    expect(handled).toBe(true);
  });
}

async function plan(): Promise<PlanDetail> {
  return PlanDetail.parse((await send('GET', PLAN_PATH)).body);
}

beforeEach(() => {
  resetPlans();
  seedPlans();
});

describe('the gate of the seeded open plan', () => {
  it('waits for the user, names the files that define the checks and shows the switches', async () => {
    const detail = await plan();
    expect(detail.gate).toMatchObject({ state: 'needs_ack', acked_at: null });
    expect(detail.gate?.check_files.length).toBeGreaterThan(0);
    expect(detail.dev_gate).toEqual({ require_gate: true, force_with_lease: false });
  });
});

describe('POST /v1/plans/:id/gate/acknowledge', () => {
  it('passes the gate of the commit shown and answers state, commit and acked_at', async () => {
    const { gate } = await plan();
    const acked = await send('POST', ACK_PATH, { commit: gate?.commit_sha });
    expect(acked.status).toBe(200);
    expect(acked.body).toMatchObject({ state: 'passed', commit: gate?.commit_sha });
    expect((await plan()).gate).toMatchObject({ state: 'passed' });
  });

  it('refuses another commit, a gate that no longer waits, a bad body and an unknown plan', async () => {
    const { gate } = await plan();
    const other = await send('POST', ACK_PATH, { commit: 'f'.repeat(40) });
    expect(other).toEqual({ status: 409, body: { code: 'gate_changed' } });
    await send('POST', ACK_PATH, { commit: gate?.commit_sha });
    const again = await send('POST', ACK_PATH, { commit: gate?.commit_sha });
    expect(again).toEqual({ status: 409, body: { code: 'gate_not_waiting' } });
    const bad = await send('POST', ACK_PATH, { commit: 'short' });
    expect(bad).toEqual({ status: 422, body: { code: 'invalid_body' } });
    const none = await send('POST', '/v1/plans/unknown/gate/acknowledge', {
      commit: 'f'.repeat(40),
    });
    expect(none).toEqual({ status: 404, body: { code: 'plan_not_found' } });
  });
});

describe('GET and PUT /v1/agents/:id/dev-gate', () => {
  it('reads the switches and changes the named one, also in the plan detail', async () => {
    const read = await send('GET', GATE_PATH);
    expect(DevGateView.parse(read.body)).toEqual({ require_gate: true, force_with_lease: false });
    const put = await send('PUT', GATE_PATH, { force_with_lease: true });
    expect(put.status).toBe(200);
    expect(DevGateView.parse(put.body)).toEqual({ require_gate: true, force_with_lease: true });
    expect((await plan()).dev_gate).toEqual({ require_gate: true, force_with_lease: true });
  });

  it('answers 403 step_up_required for switching the gate off, and changes nothing', async () => {
    const off = await send('PUT', GATE_PATH, { require_gate: false });
    expect(off).toEqual({ status: 403, body: { code: 'step_up_required' } });
    expect((await plan()).dev_gate?.require_gate).toBe(true);
  });

  it('refuses a body with no switch or an unknown key', async () => {
    expect(await send('PUT', GATE_PATH, {})).toEqual({
      status: 422,
      body: { code: 'invalid_body' },
    });
    expect((await send('PUT', GATE_PATH, { other: true })).status).toBe(422);
  });
});
