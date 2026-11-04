/**
 * Guards the Playwright mock server against drifting from the web app's zod schemas: each
 * mock route that has a schema (rooms list/detail, routines list, routine runs) must answer
 * 200 with a body the schema accepts. Routes with no zod schema (approvals, channel
 * identities, model providers, etc.) are out of scope.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentTemplateList } from '@magnet/api-contract/agent-templates';
import { AgentSkillList, SkillList } from '@magnet/api-contract/skills';
import { z, type ZodType } from 'zod';
// A relative path: the web app's jest and vite configs do not map this contract entry.
import { SecretSummary } from '../../../../packages/api-contract/src/secrets';
import { AGENT_A_ID, fixtureId } from '../../e2e/mock/ids.js';
import { handleAgentTemplates, resetAgentTemplates } from '../../e2e/mock/agentTemplates.js';
import { ORIGIN } from '../../e2e/mock/http.js';
import { handleRooms, resetRooms } from '../../e2e/mock/rooms.js';
import { handleSecrets, resetSecrets, seedPendingSecret } from '../../e2e/mock/secrets.js';
import { handleRoutines, resetRoutines } from '../../e2e/mock/routines.js';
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
  resetSecrets();
});

describe('e2e mock server matches the web app schemas', () => {
  it('GET /v1/rooms matches RoomsPage', () => {
    expectValid(handleRooms, '/v1/rooms?include_archived=true', RoomsPage);
  });

  it('GET /v1/rooms/:id matches RoomDetail', () => {
    expectValid(handleRooms, '/v1/rooms/e2e-room-launch', RoomDetail);
  });

  it('GET /v1/agents/:id/routines matches RoutinesPage', () => {
    expectValid(handleRoutines, `/v1/agents/${AGENT_A_ID}/routines`, RoutinesPage);
  });

  it('GET /v1/me/agent-templates matches AgentTemplateList', () => {
    const handle: Handle = (req, res, url) => handleAgentTemplates(req, res, url.pathname);
    expectValid(handle, '/v1/me/agent-templates', AgentTemplateList);
  });

  it('GET /v1/me/skills and /v1/agents/:id/skills match SkillList and AgentSkillList', () => {
    const handle: Handle = (req, res, url) => handleSkills(req, res, url.pathname);
    expectValid(handle, '/v1/me/skills', SkillList);
    expectValid(handle, `/v1/agents/${AGENT_A_ID}/skills`, AgentSkillList);
  });

  it('GET /v1/secrets answers a bare list of SecretSummary, filtered by status', () => {
    const summaries = z.array(SecretSummary).min(1);
    seedPendingSecret();
    expectValid(handleSecrets, '/v1/secrets', summaries);
    expectValid(handleSecrets, '/v1/secrets?status=pending', summaries);
    expect(get(handleSecrets, '/v1/secrets?status=set').body).toEqual([]);
  });

  it('GET /v1/routines/:id/runs matches RoutineRunsPage', () => {
    const id = fixtureId('routine', 1);
    expectValid(handleRoutines, `/v1/routines/${id}/runs`, RoutineRunsPage);
  });
});
