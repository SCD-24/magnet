import { describe, expect, it } from 'vitest';
import {
  DefaultAgentArchivedBody,
  DefaultAgentNotFoundBody,
  SetDefaultAgentRequest,
  SetDefaultAgentResponse,
} from './index.js';

const AGENT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('SetDefaultAgentRequest', () => {
  it('accepts a body with a ULID agentId', () => {
    expect(SetDefaultAgentRequest.parse({ agentId: AGENT_ID })).toEqual({ agentId: AGENT_ID });
  });

  it('rejects a missing, non-ULID, non-string or extra-keyed body', () => {
    for (const bad of [
      {},
      { agentId: 'not-a-ulid' },
      { agentId: AGENT_ID.toLowerCase() },
      { agentId: '81ARZ3NDEKTSV4RRFFQ69G5FAV' },
      { agentId: AGENT_ID.slice(1) },
      { agentId: 42 },
      { agentId: AGENT_ID, extra: 'x' },
    ]) {
      expect(SetDefaultAgentRequest.safeParse(bad).success).toBe(false);
    }
  });
});

describe('SetDefaultAgentResponse', () => {
  it('accepts a body with a ULID defaultAgentId', () => {
    expect(SetDefaultAgentResponse.parse({ defaultAgentId: AGENT_ID })).toEqual({
      defaultAgentId: AGENT_ID,
    });
  });

  it('rejects a missing, non-ULID or extra-keyed body', () => {
    for (const bad of [{}, { defaultAgentId: 'nope' }, { defaultAgentId: AGENT_ID, extra: 1 }]) {
      expect(SetDefaultAgentResponse.safeParse(bad).success).toBe(false);
    }
  });
});

describe('default-agent error bodies', () => {
  it('the not-found body carries code not_found and is strict', () => {
    const body = { code: 'not_found', message: 'agent not found' };
    expect(DefaultAgentNotFoundBody.safeParse(body).success).toBe(true);
    expect(DefaultAgentNotFoundBody.safeParse({ ...body, code: 'agent_archived' }).success).toBe(
      false,
    );
    expect(DefaultAgentNotFoundBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
  });

  it('the archived body carries code agent_archived and is strict', () => {
    const body = { code: 'agent_archived', message: 'agent is archived' };
    expect(DefaultAgentArchivedBody.safeParse(body).success).toBe(true);
    expect(DefaultAgentArchivedBody.safeParse({ ...body, code: 'not_found' }).success).toBe(false);
    expect(DefaultAgentArchivedBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
  });
});
