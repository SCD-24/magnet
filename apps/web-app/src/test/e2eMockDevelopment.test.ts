/**
 * Guards the development routes of the Playwright mock server against drifting from the contract:
 * their answers parse with the contract schemas, they answer 404 while off, they refuse in the
 * order services/platform-api/README.md gives, and the plan seeds parse with PlanDetail.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEV_SETTINGS, DevSettingsView, onDevSettingKeys } from '@magnet/api-contract/dev-settings';
import { PlanDetail } from '@magnet/api-contract/plan-view';
import {
  handleDevelopment,
  handleDevelopmentControl,
  resetDevelopment,
} from '../../e2e/mock/development.js';
import { handleDevelopmentStandards } from '../../e2e/mock/developmentStandards.js';
import { handleFaultControl } from '../../e2e/mock/faults.js';
import { AGENT_A_ID } from '../../e2e/mock/ids.js';
import { ORIGIN } from '../../e2e/mock/http.js';
import { OPEN_PLAN_ID, handlePlans, resetPlans } from '../../e2e/mock/plans.js';

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

const ME = '/v1/me/development';
const AGENT = `/v1/agents/${AGENT_A_ID}/development`;
const PLAN_PATH = `/v1/plans/${OPEN_PLAN_ID}`;
const FILE_SHA = 'e'.repeat(64);

const routes: Handler = (req, res, url) =>
  handleDevelopmentControl(req, res, url) ||
  handleDevelopment(req, res, url) ||
  handleDevelopmentStandards(req, res, url) ||
  handleFaultControl(req, res, url) ||
  handlePlans(req, res, url);

interface Answer {
  status: number;
  body: unknown;
}

/** Sends a request to the mock's handlers; resolves with the recorded status and JSON body. */
function send(method: string, path: string, body?: unknown): Promise<Answer> {
  return new Promise<Answer>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => resolve({ status, body: chunk ? JSON.parse(chunk) : undefined }),
    };
    const req = Object.assign([Buffer.from(JSON.stringify(body ?? {}))], { method });
    const handled = routes(
      req as never,
      res as unknown as ServerResponse,
      new URL(`${ORIGIN}${path}`),
    );
    expect(handled).toBe(true);
  });
}

const control = (body: unknown) => send('POST', '/__mock/development', body);
const view = (answer: Answer) => DevSettingsView.parse(answer.body);

beforeEach(() => {
  resetDevelopment();
  resetPlans();
});

describe('while off', () => {
  it.each([
    ['GET', ME],
    ['PUT', ME],
    ['GET', AGENT],
    ['PUT', AGENT],
    ['GET', `${ME}/standards`],
    ['PUT', `${AGENT}/standards`],
  ])('answers %s %s with 404 not_found', async (method, path) => {
    expect(await send(method, path, { set: { test_first: true } })).toEqual({
      status: 404,
      body: { code: 'not_found' },
    });
  });

  it('is off again after a switch on and a reset', async () => {
    expect((await control({ on: true })).status).toBe(204);
    expect((await send('GET', ME)).status).toBe(200);
    resetDevelopment();
    expect((await send('GET', ME)).status).toBe(404);
  });

  it('refuses a control body that is not { on: boolean }', async () => {
    expect((await control({ on: 'yes' })).status).toBe(400);
  });
});

describe('GET while on', () => {
  beforeEach(async () => {
    await control({ on: true });
  });

  it('lists every key that is on with its catalogue default and the source default', async () => {
    const { values } = view(await send('GET', ME));
    expect(Object.keys(values)).toEqual(onDevSettingKeys());
    for (const key of onDevSettingKeys()) {
      expect(values[key]).toEqual({ value: DEV_SETTINGS[key].default, source: 'default' });
    }
  });

  it('answers the agent value, else the user value, else the default', async () => {
    await send('PUT', ME, { set: { verify_attempts: 5, test_first: true } });
    await send('PUT', AGENT, { set: { verify_attempts: 7 } });
    const agent = view(await send('GET', AGENT)).values;
    expect(agent.verify_attempts).toEqual({ value: 7, source: 'agent' });
    expect(agent.test_first).toEqual({ value: true, source: 'user' });
    expect(agent.wave_width).toEqual({ value: null, source: 'default' });
    expect(view(await send('GET', ME)).values.verify_attempts).toEqual({
      value: 5,
      source: 'user',
    });
    const cleared = await send('PUT', AGENT, { clear: ['verify_attempts'] });
    expect(view(cleared).values.verify_attempts).toEqual({ value: 5, source: 'user' });
  });
});

describe('PUT refusals', () => {
  beforeEach(async () => {
    await control({ on: true });
  });

  /** The refused write's status and code, and that the value the write named is unchanged. */
  async function refused(path: string, body: unknown): Promise<[number, string]> {
    const answer = await send('PUT', path, body);
    const code = (answer.body as { code: string }).code;
    expect(view(await send('GET', path)).values.verify_attempts?.source).toBe('default');
    return [answer.status, code];
  }

  it('refuses a name that is not in the catalogue, the reserved standards key, as unknown', async () => {
    expect(await refused(ME, { set: { nope: 1 } })).toEqual([422, 'setting_unknown']);
    expect(await refused(ME, { set: { standards: {} } })).toEqual([422, 'setting_unknown']);
    expect(await refused(ME, { clear: ['nope'] })).toEqual([422, 'setting_unknown']);
  });

  it('refuses a body the contract refuses with 400 invalid_body', async () => {
    expect(await refused(ME, {})).toEqual([400, 'invalid_body']);
    expect(await refused(ME, { set: { verify_attempts: 4 }, clear: ['verify_attempts'] })).toEqual([
      400,
      'invalid_body',
    ]);
    expect(await refused(ME, { set: { verify_attempts: 4 }, extra: 1 })).toEqual([
      400,
      'invalid_body',
    ]);
  });

  it('refuses a user-only key on the agent path and no_checks on both paths as scope', async () => {
    expect(await refused(AGENT, { set: { follow_up: false } })).toEqual([422, 'setting_scope']);
    expect(await refused(ME, { set: { no_checks: true } })).toEqual([422, 'setting_scope']);
    expect(await refused(AGENT, { clear: ['no_checks'] })).toEqual([422, 'setting_scope']);
  });

  it('refuses a value its key refuses as invalid', async () => {
    expect(await refused(ME, { set: { verify_attempts: 99 } })).toEqual([422, 'setting_invalid']);
    expect(await refused(ME, { set: { test_first: 'yes' } })).toEqual([422, 'setting_invalid']);
  });

  it('checks unknown, then the body, then scope, then the value', async () => {
    const both = { set: { nope: 1 }, clear: ['nope'] };
    expect(await refused(AGENT, both)).toEqual([422, 'setting_unknown']);
    const twice = { set: { follow_up: true }, clear: ['follow_up'] };
    expect(await refused(AGENT, twice)).toEqual([400, 'invalid_body']);
    expect(await refused(AGENT, { set: { follow_up: 'x', verify_attempts: 99 } })).toEqual([
      422,
      'setting_scope',
    ]);
  });
});

describe('the step-up', () => {
  const GATE_OFF = { set: { require_gate: false } };

  it('lets a loosening change through while the caller has a step-up', async () => {
    await control({ on: true });
    await send('PUT', ME, { set: { require_gate: true } });
    const answer = await send('PUT', ME, GATE_OFF);
    expect(view(answer).values.require_gate).toEqual({ value: false, source: 'user' });
  });

  it('refuses a loosening change with 403 and writes nothing when the control said stepUp false', async () => {
    await control({ on: true, stepUp: false });
    const tighten = await send('PUT', ME, { set: { require_gate: true } });
    expect(view(tighten).values.require_gate?.value).toBe(true);
    const mixed = await send('PUT', ME, { set: { test_first: true, require_gate: false } });
    expect(mixed.status).toBe(403);
    expect((mixed.body as { code: string }).code).toBe('step_up_required');
    const after = view(await send('GET', ME)).values;
    expect(after.require_gate?.value).toBe(true);
    expect(after.test_first?.value).toBe(false);
    expect((await send('PUT', ME, { clear: ['require_gate'] })).status).toBe(403);
  });

  it('judges an agent change against the value in effect, which falls back to the user value', async () => {
    await control({ on: true, stepUp: false });
    await send('PUT', ME, { set: { require_gate: true } });
    expect((await send('PUT', AGENT, { clear: ['require_gate'] })).status).toBe(200);
    expect((await send('PUT', AGENT, GATE_OFF)).status).toBe(403);
    expect((await send('PUT', AGENT, { set: { require_gate: true } })).status).toBe(200);
  });
});

describe('standards', () => {
  const DOC = { coding: { max_file_lines: 300 } };

  beforeEach(async () => {
    await control({ on: true });
  });

  it('answers {doc: {}} while none is stored, then what was stored, apart per owner', async () => {
    expect(await send('GET', `${ME}/standards`)).toEqual({ status: 200, body: { doc: {} } });
    const saved = await send('PUT', `${ME}/standards`, { doc: DOC });
    expect(saved).toEqual({ status: 200, body: { doc: DOC } });
    expect((await send('GET', `${ME}/standards`)).body).toEqual({ doc: DOC });
    expect((await send('GET', `${AGENT}/standards`)).body).toEqual({ doc: {} });
  });

  it('answers 422 standards_invalid with the path of the first problem and stores nothing', async () => {
    const bad = await send('PUT', `${ME}/standards`, { doc: { coding: { max_file_lines: 10 } } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({
      code: 'standards_invalid',
      path: 'doc.coding.max_file_lines',
    });
    expect((await send('GET', `${ME}/standards`)).body).toEqual({ doc: {} });
  });

  it('clears the stored document with an empty one', async () => {
    await send('PUT', `${AGENT}/standards`, { doc: DOC });
    expect((await send('PUT', `${AGENT}/standards`, { doc: {} })).body).toEqual({ doc: {} });
    expect((await send('GET', `${AGENT}/standards`)).body).toEqual({ doc: {} });
  });

  it.each([
    [{}, 'doc'],
    [{ doc: DOC, extra: 1 }, 'extra'],
  ])('answers 422 standards_invalid for the body %j, naming %s', async (body, path) => {
    const sent = await send('PUT', `${ME}/standards`, body);
    expect([sent.status, sent.body]).toEqual([
      422,
      { code: 'standards_invalid', message: `invalid at ${path}`, path },
    ]);
    expect((await send('GET', `${ME}/standards`)).body).toEqual({ doc: {} });
  });
});

describe('agent ids', () => {
  beforeEach(async () => {
    await control({ on: true });
  });

  it.each([
    ['GET', '/v1/agents/not-a-ulid/development'],
    ['PUT', '/v1/agents/not-a-ulid/development'],
    ['GET', '/v1/agents/not-a-ulid/development/standards'],
    ['PUT', '/v1/agents/not-a-ulid/development/standards'],
  ])('answers %s %s with 400 invalid_id', async (method, path) => {
    expect(await send(method, path, {})).toEqual({
      status: 400,
      body: { code: 'invalid_id', message: 'invalid id' },
    });
  });
});

describe('the plan seeds', () => {
  async function seeded(body: unknown) {
    const answer = await send('POST', '/__mock/plans', body);
    return { answer, plan: PlanDetail.parse((await send('GET', PLAN_PATH)).body) };
  }

  it('leave the seeded open plan without standards and health lists by default', async () => {
    const { plan } = await seeded({ plans: 'seeded' });
    expect(plan.standards).toBeNull();
    expect(plan.check_setup?.health).toMatchObject({ slowest_tests: [], flaky_tests: [] });
  });

  it('standards: pending gives a pending repository file that loosens one value, which decide applies', async () => {
    const { plan } = await seeded({ plans: 'seeded', standards: 'pending' });
    expect(plan.standards?.repo?.state).toBe('pending');
    expect(plan.standards?.repo?.loosens).toHaveLength(1);
    const decided = await send('POST', `${PLAN_PATH}/standards/decide`, {
      sha256: FILE_SHA,
      approve: true,
    });
    expect(PlanDetail.parse(decided.body).standards?.repo?.state).toBe('applied');
  });

  it('health: listed gives a row in each of the four lists', async () => {
    const { plan } = await seeded({ plans: 'seeded', health: 'listed' });
    const health = plan.check_setup?.health;
    expect(health?.state).toBe('ok');
    if (health?.state !== 'ok') return;
    for (const list of [health.slowest_tests, health.flaky_tests, health.flaky_checks]) {
      expect(list.length).toBeGreaterThan(0);
    }
    expect(health.over_budget.length).toBeGreaterThan(0);
  });

  it('refuses a word it does not know and a seed beside plans: none', async () => {
    expect((await send('POST', '/__mock/plans', { plans: 'seeded', health: 'x' })).status).toBe(
      400,
    );
    expect(
      (await send('POST', '/__mock/plans', { plans: 'none', standards: 'pending' })).status,
    ).toBe(400);
  });
});
