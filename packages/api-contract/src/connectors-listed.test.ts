import { describe, expect, it } from 'vitest';
import {
  CompleteListedRequest,
  CompleteListedResponse,
  EnableWriteRequest,
  EnableWriteResponse,
  ListedConnectorList,
  StartListedRequest,
  StartListedResponse,
} from './connectors.js';

const CONN_ID = '01HZY3K6V8Q2N4R5S7T9W0X1YZ';

describe('listed connector schemas', () => {
  const AUTHORIZE = 'https://github.com/login/oauth/authorize?state=s';
  const listed = {
    ...{ id: 'github', name: 'GitHub', tool_prefix: 'github' },
    ...{ endpoint: 'https://api.githubcopilot.com/mcp/', read_scopes: ['repo'], write_scopes: [] },
    tools: [{ name: 'get_me', toolset: 'context', risk_class: 'read', description: 'Profile' }],
  };

  it('parse a catalogue entry and refuse an unknown risk class', () => {
    expect(ListedConnectorList.parse([listed])).toEqual([listed]);
    const tool = { ...listed.tools[0], risk_class: 'admin' };
    expect(ListedConnectorList.safeParse([{ ...listed, tools: [tool] }]).success).toBe(false);
  });

  it('accept a listed id and refuse a malformed one or extra fields', () => {
    expect(StartListedRequest.safeParse({ listed_id: 'github-enterprise' }).success).toBe(true);
    for (const body of [{ listed_id: 'GitHub' }, { listed_id: '' }, {}]) {
      expect(StartListedRequest.safeParse(body).success).toBe(false);
    }
    const extra = { listed_id: 'github', connection_id: CONN_ID };
    expect(StartListedRequest.safeParse(extra).success).toBe(false);
  });

  it('accept a state and code; refuse a caller-sent connection id or user id', () => {
    const body = { state: 'abc_DEF-123', code: 'code/with+chars' };
    expect(CompleteListedRequest.parse(body)).toEqual(body);
    for (const bad of [
      { ...body, connection_id: CONN_ID },
      { ...body, user_id: 'u' },
      { ...body, state: 'has space' },
      { ...body, code: '' },
      { state: body.state },
    ]) {
      expect(CompleteListedRequest.safeParse(bad).success).toBe(false);
    }
  });

  it('require a connection id to enable write', () => {
    expect(EnableWriteRequest.safeParse({ connection_id: CONN_ID }).success).toBe(true);
    expect(EnableWriteRequest.safeParse({ connection_id: 'nope' }).success).toBe(false);
  });

  it('parse the responses', () => {
    const start = { authorize_url: AUTHORIZE, connection_id: CONN_ID };
    expect(StartListedResponse.parse(start)).toEqual(start);
    expect(StartListedResponse.safeParse({ ...start, authorize_url: 'http://x' }).success).toBe(
      false,
    );
    expect(CompleteListedResponse.parse({ connection_id: CONN_ID, write: false })).toEqual({
      connection_id: CONN_ID,
      write: false,
    });
    expect(EnableWriteResponse.parse({ authorize_url: AUTHORIZE })).toEqual({
      authorize_url: AUTHORIZE,
    });
  });
});
