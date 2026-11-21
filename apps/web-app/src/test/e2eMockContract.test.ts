/**
 * Guards the Playwright mock server against drifting from the web app's zod schemas: each
 * mock route that has a schema (rooms list/detail, routines list, routine runs) must answer
 * 200 with a body the schema accepts. Routes with no zod schema (approvals, channel
 * identities, model providers, etc.) are out of scope.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentTemplateList } from '@magnet/api-contract/agent-templates';
import { AgentPin, AgentPins, RetrievalStatus } from '@magnet/api-contract/retrieval';
import { AgentSkillList, Skill, SkillList } from '@magnet/api-contract/skills';
import { AgentSetupState, SetupItem, SetupList, SetupPreview } from '@magnet/api-contract/setups';
import { PlanChecksView, PlanDetail, PlanList } from '@magnet/api-contract/plan-view';
import { z, type ZodType } from 'zod';
// A relative path: the web app's jest and vite configs do not map this contract entry.
import { SecretSummary } from '../../../../packages/api-contract/src/secrets';
import { AGENT_A_ID, AGENT_B_ID, AGENT_C_ID, fixtureId } from '../../e2e/mock/ids.js';
import { handleAgentTemplates, resetAgentTemplates } from '../../e2e/mock/agentTemplates.js';
import { ORIGIN } from '../../e2e/mock/http.js';
import { handleRooms, resetRooms } from '../../e2e/mock/rooms.js';
import { OPEN_PLAN_ID, handlePlans, resetPlans, seedPlans } from '../../e2e/mock/plans.js';
import { handleSecrets, resetSecrets, seedPendingSecret } from '../../e2e/mock/secrets.js';
import { handleRoutines, resetRoutines } from '../../e2e/mock/routines.js';
import { handleSetups, resetSetups } from '../../e2e/mock/setups.js';
import { handleKnowledge, resetKnowledge, setKnowledge } from '../../e2e/mock/knowledge.js';
import { handleSkills, resetSkills } from '../../e2e/mock/skills.js';
import { RoomDetail, RoomsPage } from '../roomsApi';
import { RoutineRunsPage, RoutinesPage } from '../routinesApi';

type Handle = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/** Calls a handler with a fake GET and returns the recorded status and parsed JSON body. */
function get(handle: Handle, path: string): { status: number; body: unknown } {
  let status = 0;
  let raw = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    end: (chunk?: string) => {
      raw = chunk ?? '';
    },
  };
  const req = { method: 'GET' } as IncomingMessage;
  const handled = handle(req, res as unknown as ServerResponse, new URL(`${ORIGIN}${path}`));
  expect(handled).toBe(true);
  return { status, body: JSON.parse(raw) };
}

/** Sends a JSON write to the rooms handler; resolves with the recorded status and body. */
function write(method: string, path: string, body: unknown, defaultAgentId?: string) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => resolve({ status, body: JSON.parse(chunk ?? '{}') }),
    };
    const req = Object.assign([Buffer.from(JSON.stringify(body))], { method });
    const url = new URL(`${ORIGIN}${path}`);
    handleRooms(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      url,
      defaultAgentId,
    );
  });
}

/** Sends a JSON write to any handler; resolves with the recorded status and raw body text. */
function send(handle: Handle, method: string, path: string, body?: unknown) {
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
    handle(req as unknown as IncomingMessage, res as unknown as ServerResponse, url);
  });
}

const skillsHandle: Handle = (req, res, url) => handleSkills(req, res, url.pathname);

function expectValid(handle: Handle, path: string, schema: ZodType): void {
  const { status, body } = get(handle, path);
  expect(status).toBe(200);
  expect(() => schema.parse(body)).not.toThrow();
}

beforeEach(() => {
  resetAgentTemplates();
  resetRooms();
  resetRoutines();
  resetSkills();
  resetSetups();
  resetSecrets();
  resetPlans();
  resetKnowledge();
});

describe('e2e mock server matches the web app schemas', () => {
  it('GET /v1/rooms matches RoomsPage', () => {
    expectValid(handleRooms, '/v1/rooms?include_archived=true', RoomsPage);
  });

  it('GET /v1/rooms/:id matches RoomDetail', () => {
    expectValid(handleRooms, '/v1/rooms/e2e-room-launch', RoomDetail);
  });

  it('POST /v1/rooms leads a 2+ agent room with the default agent, else the first', async () => {
    const both = { title: 'T', agent_ids: [AGENT_B_ID, AGENT_A_ID] };
    const made = await write('POST', '/v1/rooms', both, AGENT_A_ID);
    expect(made.status).toBe(201);
    expect(RoomDetail.parse(made.body).lead_agent_id).toBe(AGENT_A_ID);
    expect((await write('POST', '/v1/rooms', both, AGENT_C_ID)).body.lead_agent_id).toBe(
      AGENT_B_ID,
    );
    const solo = { title: 'T', agent_ids: [AGENT_B_ID] };
    expect((await write('POST', '/v1/rooms', solo, AGENT_B_ID)).body.lead_agent_id).toBeNull();
  });

  it('PATCH /v1/rooms/:id refuses clearing the lead of a 2+ agent room only', async () => {
    const clear = { expected_version: 1, lead_agent_id: null };
    const refused = await write('PATCH', '/v1/rooms/e2e-room-launch', clear);
    expect(refused).toMatchObject({ status: 409, body: { code: 'lead_required' } });
    const retro = await write('PATCH', '/v1/rooms/e2e-room-retro', {
      ...clear,
      expected_version: 2,
    });
    expect(retro.status).toBe(200);
    const renamed = await write('PATCH', '/v1/rooms/e2e-room-launch', {
      expected_version: 1,
      title: 'X',
    });
    expect(renamed.status).toBe(200);
  });

  it('PUT of a member fills the lead of a leadless room that reaches 2 agents', async () => {
    const add = await write('PUT', `/v1/rooms/e2e-room-retro/members/${AGENT_B_ID}`, {
      wake: 'mention',
    });
    expect(add.status).toBe(201);
    const retro = RoomDetail.parse(get(handleRooms, '/v1/rooms/e2e-room-retro').body);
    expect(retro).toMatchObject({ lead_agent_id: AGENT_A_ID, version: 3 });
    const seeded = await write('POST', '/v1/__mock/rooms/leadless', {});
    expect(seeded.body.lead_agent_id).toBeNull();
    const path = `/v1/rooms/${String(seeded.body.id)}`;
    await write('PUT', `${path}/members/${AGENT_A_ID}`, { wake: 'all' }, AGENT_B_ID);
    expect(get(handleRooms, path).body).toMatchObject({ lead_agent_id: null, version: 1 });
  });

  it('PUT of a member makes the default agent the lead when it joins a leadless room', async () => {
    const add = { wake: 'all' };
    await write('PUT', `/v1/rooms/e2e-room-retro/members/${AGENT_C_ID}`, add, AGENT_C_ID);
    const retro = get(handleRooms, '/v1/rooms/e2e-room-retro').body;
    expect(retro).toMatchObject({ lead_agent_id: AGENT_C_ID });
  });

  it('GET /v1/agents/:id/routines matches RoutinesPage', () => {
    expectValid(handleRoutines, `/v1/agents/${AGENT_A_ID}/routines`, RoutinesPage);
  });

  it('GET /v1/me/agent-templates matches AgentTemplateList', () => {
    const handle: Handle = (req, res, url) => handleAgentTemplates(req, res, url.pathname);
    expectValid(handle, '/v1/me/agent-templates', AgentTemplateList);
    const { templates } = AgentTemplateList.parse(get(handle, '/v1/me/agent-templates').body);
    expect(templates.every((t) => typeof t.setupKey === 'string')).toBe(true);
    expect(templates.find((t) => t.key === 'dev')?.setupKey).toBe('developer');
  });

  it('GET /v1/me/setups and /v1/agents/:id/setup[/preview] match the setups schemas', () => {
    expectValid(handleSetups, '/v1/me/setups', SetupList);
    expectValid(handleSetups, `/v1/agents/${AGENT_A_ID}/setup`, AgentSetupState);
    expectValid(handleSetups, `/v1/agents/${AGENT_A_ID}/setup/preview?key=general`, SetupPreview);
    expect(SetupList.parse(get(handleSetups, '/v1/me/setups').body).setups).toHaveLength(1);
  });

  it('POST and DELETE /v1/me/setups[/:key] answer SetupItem and are reflected by GET', async () => {
    const created = await send(handleSetups, 'POST', '/v1/me/setups', {
      title: 'Mine',
      description: 'd',
      fromAgent: AGENT_A_ID,
    });
    expect(created.status).toBe(201);
    const item = SetupItem.parse(created.body);
    const listedKeys = () =>
      SetupList.parse(get(handleSetups, '/v1/me/setups').body).setups.map((s) => s.key);
    expect(listedKeys()).toContain(item.key);
    const removed = await send(handleSetups, 'DELETE', `/v1/me/setups/${item.key}`);
    expect(removed).toEqual({ status: 204, body: undefined });
    expect(listedKeys()).not.toContain(item.key);
  });

  it('PUT and DELETE /v1/agents/:id/setup answer AgentSetupState with the new key', async () => {
    const path = `/v1/agents/${AGENT_A_ID}/setup`;
    const made = await send(handleSetups, 'POST', '/v1/me/setups', {
      title: 'Mine',
      description: 'd',
      fromAgent: AGENT_A_ID,
    });
    const { key } = SetupItem.parse(made.body);
    const applied = await send(handleSetups, 'PUT', path, { key, expected_version: 1 });
    expect(applied.status).toBe(200);
    expect(AgentSetupState.parse(applied.body)).toMatchObject({ key, definitionVersion: 2 });
    const cleared = await send(handleSetups, 'DELETE', `${path}?expected_version=2`);
    expect(cleared.status).toBe(200);
    expect(AgentSetupState.parse(cleared.body)).toMatchObject({ key: null, definitionVersion: 3 });
    expect(AgentSetupState.parse(get(handleSetups, path).body).key).toBeNull();
  });

  it('GET /v1/me/skills and /v1/agents/:id/skills match SkillList and AgentSkillList', () => {
    const handle: Handle = (req, res, url) => handleSkills(req, res, url.pathname);
    expectValid(handle, '/v1/me/skills', SkillList);
    expectValid(handle, `/v1/agents/${AGENT_A_ID}/skills`, AgentSkillList);
  });

  it('PUT and DELETE /v1/me/skills/:key/default answer Skill and show in the list', async () => {
    const list = () => SkillList.parse(get(skillsHandle, '/v1/me/skills').body).skills;
    const { key } = list()[0] as Skill;
    const path = `/v1/me/skills/${key}/default`;
    const put = await send(skillsHandle, 'PUT', path, { enabled: false });
    expect(put.status).toBe(200);
    expect(Skill.parse(put.body)).toMatchObject({ key, defaultEnabled: false });
    expect(list().find((s) => s.key === key)?.defaultEnabled).toBe(false);
    expect(await send(skillsHandle, 'DELETE', path)).toEqual({ status: 204, body: undefined });
    expect(list().find((s) => s.key === key)?.defaultEnabled).toBe(true);
  });

  it('GET /v1/secrets answers a bare list of SecretSummary, filtered by status', () => {
    const summaries = z.array(SecretSummary).min(1);
    seedPendingSecret();
    expectValid(handleSecrets, '/v1/secrets', summaries);
    expectValid(handleSecrets, '/v1/secrets?status=pending', summaries);
    expect(get(handleSecrets, '/v1/secrets?status=set').body).toEqual([]);
  });

  it('GET /v1/agents/:id/plans and /v1/plans/:id of the seeded plans match the plan view', () => {
    seedPlans();
    const listPath = `/v1/agents/${AGENT_A_ID}/plans`;
    expectValid(handlePlans, listPath, PlanList);
    const { plans } = PlanList.parse(get(handlePlans, listPath).body);
    expect(plans).toHaveLength(2);
    for (const { id } of plans) expectValid(handlePlans, `/v1/plans/${id}`, PlanDetail);
  });

  it('the seeded open plan carries checks with a replacing, an unbound and an empty-script proposal', () => {
    seedPlans();
    const { check_setup } = PlanDetail.parse(get(handlePlans, `/v1/plans/${OPEN_PLAN_ID}`).body);
    const checks = PlanChecksView.parse(check_setup);
    expect(checks.approved).toHaveLength(1);
    expect(checks.health).toMatchObject({ state: 'ok', flaky_checks: [] });
    expect(checks.runs[0]?.results.some((r) => r.flaky)).toBe(true);
    const [replacing, unbound] = checks.pending;
    expect(replacing).toMatchObject({ replaces: true, source: 'changed' });
    expect(replacing?.previous).not.toBeNull();
    expect(unbound).toMatchObject({ script_bound: false, script_text: '', previous: null });
    const { needs } = PlanDetail.parse(get(handlePlans, `/v1/plans/${OPEN_PLAN_ID}`).body);
    expect(needs).toBe('approval');
  });

  it('the four checks routes answer a PlanChecksView and refuse an unknown hash or check', async () => {
    seedPlans();
    const base = `/v1/plans/${OPEN_PLAN_ID}/checks`;
    const detail = PlanDetail.parse(get(handlePlans, `/v1/plans/${OPEN_PLAN_ID}`).body);
    const [first, second] = PlanChecksView.parse(detail.check_setup).pending;
    const hash = first?.approval_hash ?? '';
    const decided = await send(handlePlans, 'POST', `${base}/decision`, {
      approve: [hash],
      reject: [second?.approval_hash],
    });
    expect(decided.status).toBe(200);
    const view = PlanChecksView.parse(decided.body);
    expect(view.pending).toEqual([]);
    expect(view.approved.map((c) => c.script_text)).toEqual(['vitest run --coverage']);
    const again = await send(handlePlans, 'POST', `${base}/decision`, {
      approve: [hash],
      reject: [],
    });
    expect(again).toEqual({ status: 404, body: { code: 'check_unknown' } });
    const off = await send(handlePlans, 'PATCH', `${base}/unit`, {
      enabled: false,
      paths: ['src'],
    });
    expect(PlanChecksView.parse(off.body).approved[0]).toMatchObject({
      enabled: false,
      paths: ['src'],
    });
    const none = await send(handlePlans, 'PUT', `${base}/setting`, { no_checks: true });
    expect(PlanChecksView.parse(none.body).no_checks).toBe(true);
    const gone = await send(handlePlans, 'DELETE', `${base}/unit`);
    expect(PlanChecksView.parse(gone.body).approved).toEqual([]);
    expect(await send(handlePlans, 'DELETE', `${base}/unit`)).toMatchObject({ status: 404 });
    const bad = await send(handlePlans, 'POST', `${base}/decision`, { approve: [], reject: [] });
    expect(bad).toEqual({ status: 422, body: { code: 'invalid_body' } });
  });

  it('GET /v1/agents/:id/plans lists no plan until they are seeded', () => {
    expect(get(handlePlans, `/v1/agents/${AGENT_A_ID}/plans`).body).toEqual({ plans: [] });
  });

  describe('knowledge routes (retrieval and pins)', () => {
    const pins = `/v1/agents/${AGENT_A_ID}/pins`;

    /** Pins a typed text to the fixture agent; resolves with the pin's id. */
    async function pinText(): Promise<string> {
      const made = await send(handleKnowledge, 'POST', pins, { title: 'Notes', text: 'Short.' });
      return AgentPin.parse(made.body).id;
    }

    it('answers 404 not_found on every knowledge route while the feature is off', async () => {
      const pin = `${pins}/pin-1`;
      const routes: [string, string, unknown?][] = [
        ['GET', '/v1/me/retrieval'],
        ['PUT', '/v1/me/retrieval', { setting: { embeddings: 'off' }, version: 0 }],
        ['GET', pins],
        ['POST', pins, { title: 'Notes', text: 'Short.' }],
        ['PATCH', pin, { trusted: true }],
        ['POST', `${pin}/refresh`],
        ['DELETE', pin],
      ];
      for (const [method, path, body] of routes) {
        expect(await send(handleKnowledge, method, path, body)).toEqual({
          status: 404,
          body: { code: 'not_found' },
        });
      }
    });

    describe('with the feature on', () => {
      beforeEach(() => setKnowledge(true));

      it('GET /v1/me/retrieval matches RetrievalStatus', () => {
        expectValid(handleKnowledge, '/v1/me/retrieval', RetrievalStatus);
      });

      it('PUT /v1/me/retrieval answers the status with the setting at the next version', async () => {
        const put = await send(handleKnowledge, 'PUT', '/v1/me/retrieval', {
          setting: { embeddings: 'default' },
          version: 0,
        });
        expect(put.status).toBe(200);
        const { embedding } = RetrievalStatus.parse(put.body);
        expect(embedding).toEqual({ embeddings: 'default', version: 1 });
      });

      it('GET /v1/agents/:id/pins matches AgentPins', async () => {
        await pinText();
        expectValid(handleKnowledge, pins, AgentPins);
      });

      it('POST /v1/agents/:id/pins answers 201 with an AgentPin', async () => {
        const made = await send(handleKnowledge, 'POST', pins, { title: 'Notes', text: 'Short.' });
        expect(made.status).toBe(201);
        expect(AgentPin.parse(made.body)).toMatchObject({ title: 'Notes', trusted: false });
      });

      it('PATCH /v1/agents/:id/pins/:pinId answers 200 with an AgentPin', async () => {
        const id = await pinText();
        const patched = await send(handleKnowledge, 'PATCH', `${pins}/${id}`, { trusted: true });
        expect(patched.status).toBe(200);
        expect(AgentPin.parse(patched.body)).toMatchObject({ id, trusted: true });
      });

      it('POST .../pins/:pinId/refresh answers 200 with an AgentPin', async () => {
        const id = await pinText();
        const refreshed = await send(handleKnowledge, 'POST', `${pins}/${id}/refresh`);
        expect(refreshed.status).toBe(200);
        expect(AgentPin.parse(refreshed.body).id).toBe(id);
      });

      it('DELETE .../pins/:pinId answers 204 and the pin leaves the list', async () => {
        const id = await pinText();
        const removed = await send(handleKnowledge, 'DELETE', `${pins}/${id}`);
        expect(removed).toEqual({ status: 204, body: undefined });
        expect(AgentPins.parse(get(handleKnowledge, pins).body).pins).toEqual([]);
      });
    });
  });

  it('GET /v1/routines/:id/runs matches RoutineRunsPage', () => {
    const id = fixtureId('routine', 1);
    expectValid(handleRoutines, `/v1/routines/${id}/runs`, RoutineRunsPage);
  });
});
