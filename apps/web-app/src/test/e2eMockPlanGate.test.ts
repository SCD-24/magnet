/**
 * Guards the gate routes of the Playwright mock server against drifting from the contract: the
 * seeded open plan carries a gate that waits for the user, and the three routes answer like
 * platform-api.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DevGateView, DevUserSettings, PlanDetail } from '@magnet/api-contract/plan-view';
import { AGENT_A_ID } from '../../e2e/mock/ids.js';
import { ORIGIN, type Handler } from '../../e2e/mock/http.js';
import {
  OPEN_PLAN_ID,
  SHIPPED_PLAN_ID,
  handlePlans,
  resetPlans,
  seedPlans,
} from '../../e2e/mock/plans.js';
import { handleDevSettings, resetDevSettings } from '../../e2e/mock/prApproval.js';

const PLAN_PATH = `/v1/plans/${OPEN_PLAN_ID}`;
const ACK_PATH = `${PLAN_PATH}/gate/acknowledge`;
const GATE_PATH = `/v1/agents/${AGENT_A_ID}/dev-gate`;
const SETTINGS_PATH = '/v1/me/dev-settings';

/** Sends a request to the plans handler; resolves with the recorded status and JSON body. */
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
    const handled = handler(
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
  resetDevSettings();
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

describe('the pull request of the seeded shipped plan', () => {
  it('parses against the contract with a running follow-up', async () => {
    const shipped = PlanDetail.parse((await send('GET', `/v1/plans/${SHIPPED_PLAN_ID}`)).body);
    expect(shipped.pr).toMatchObject({ state: 'open', ci_state: 'failed' });
    expect(shipped.pr?.follow_up?.enabled).toBe(true);
    expect((await plan()).pr).toBeUndefined();
  });
});

describe('GET and PUT /v1/me/dev-settings', () => {
  const call = (method: string, body?: unknown) =>
    send(method, SETTINGS_PATH, body, handleDevSettings);

  it('reads the defaults and changes the named field', async () => {
    expect(DevUserSettings.parse((await call('GET')).body)).toEqual({
      follow_up: true,
      follow_up_days: 7,
    });
    const put = await call('PUT', { follow_up_days: 14 });
    expect(put.status).toBe(200);
    expect(DevUserSettings.parse(put.body)).toEqual({ follow_up: true, follow_up_days: 14 });
    expect(DevUserSettings.parse((await call('GET')).body).follow_up_days).toBe(14);
  });

  it('refuses days outside 1 to 30, an empty body and an unknown key', async () => {
    const refused = { status: 422, body: { code: 'invalid_body' } };
    expect(await call('PUT', { follow_up_days: 0 })).toEqual(refused);
    expect(await call('PUT', { follow_up_days: 31 })).toEqual(refused);
    expect(await call('PUT', {})).toEqual(refused);
    expect(await call('PUT', { other: true })).toEqual(refused);
  });
});
