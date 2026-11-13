import { describe, expect, it } from 'vitest';
import {
  ConnectFailureBody,
  ConnectionItem,
  ConnectionList,
  ConnectorListItem,
  CreateConnectionRequest,
  CreateConnectionResponse,
  CompleteListedRequest,
  CompleteListedResponse,
  DisconnectFailureBody,
  EnableWriteRequest,
  EnableWriteResponse,
  ListedConnectorList,
  PreviewConnectorRequest,
  PreviewConnectorResponse,
  RegisterConnectorRequest,
  RegisterConnectorResponse,
  StartListedRequest,
  StartListedResponse,
} from './connectors.js';

const HASH = 'a1b2c3d4e5f60718';
const CONN_ID = '01HZY3K6V8Q2N4R5S7T9W0X1YZ';
const SCHEMA = { type: 'object', properties: {} };
const tool = {
  name: 'lookup',
  description: 'Look up a record',
  input_schema: SCHEMA,
  lint_findings: ['missing-description: no description'],
  annotations: { readOnlyHint: true },
  proposed_class: 'read',
};
const register = {
  url: 'https://connector.example.com/mcp',
  prefix: 'crm',
  credential_handle: 'user.crm-token',
  expected_schema_hash: HASH,
  risk_classes: { lookup: 'read', update: 'write-reversible' },
};

describe('PreviewConnectorRequest', () => {
  it('accepts an https url with or without a credential handle', () => {
    expect(PreviewConnectorRequest.safeParse({ url: register.url }).success).toBe(true);
    expect(
      PreviewConnectorRequest.safeParse({ url: register.url, credential_handle: '' }).success,
    ).toBe(true);
    expect(
      PreviewConnectorRequest.safeParse({ url: register.url, credential_handle: 'user.crm' })
        .success,
    ).toBe(true);
  });

  it('rejects a non-https or malformed url', () => {
    expect(PreviewConnectorRequest.safeParse({ url: 'http://connector.example.com' }).success).toBe(
      false,
    );
    expect(PreviewConnectorRequest.safeParse({ url: 'connector.example.com' }).success).toBe(false);
  });

  it('accepts a conn.<ULID> handle', () => {
    const credential_handle = 'conn.01HZY3K6V8Q2N4R5S7T9W0X1YZ';
    expect(
      PreviewConnectorRequest.safeParse({ url: register.url, credential_handle }).success,
    ).toBe(true);
  });

  it('rejects a credential handle that is not empty, user-prefixed or conn.<ULID>', () => {
    for (const credential_handle of [
      'cred:crm',
      'user.',
      'user. crm',
      'user.a b',
      'USER.crm',
      'conn.',
      'conn.not-a-ulid',
      'conn.01HZY3K6V8Q2N4R5S7T9W0X1YZ0',
    ]) {
      expect(
        PreviewConnectorRequest.safeParse({ url: register.url, credential_handle }).success,
      ).toBe(false);
    }
  });

  it('rejects unknown fields', () => {
    expect(PreviewConnectorRequest.safeParse({ url: register.url, extra: 1 }).success).toBe(false);
  });

  it('accepts a write-only api_key with optional name, header and scheme', () => {
    const body = { url: register.url, api_key: 'fake-key-123' };
    expect(PreviewConnectorRequest.parse(body)).toEqual(body);
    const full = { ...body, name: 'CRM', header: 'X-Api-Key', scheme: '', credential_handle: '' };
    expect(PreviewConnectorRequest.parse(full)).toEqual(full);
  });

  it('rejects a bad key, key fields without a key, and a key with a credential handle', () => {
    for (const bad of [
      { api_key: 'fake key' },
      { api_key: '' },
      { api_key: 'fake-key-123', header: 'X Api' },
      { api_key: 'fake-key-123', scheme: 'Bearer ' },
      { api_key: 'fake-key-123', name: '  ' },
      { name: 'CRM' },
      { header: 'X-Api-Key' },
      { scheme: 'Bearer' },
      { api_key: 'fake-key-123', credential_handle: 'user.crm' },
    ]) {
      expect(PreviewConnectorRequest.safeParse({ url: register.url, ...bad }).success).toBe(false);
    }
  });
});

describe('PreviewConnectorResponse', () => {
  it('parses a preview with its tools and schema hash', () => {
    const body = { tools: [tool], schema_hash: HASH };
    expect(PreviewConnectorResponse.parse(body)).toEqual(body);
  });

  it('parses an optional connection id, which must be a ULID', () => {
    const body = { tools: [tool], schema_hash: HASH, connection_id: CONN_ID };
    expect(PreviewConnectorResponse.parse(body)).toEqual(body);
    expect(PreviewConnectorResponse.safeParse({ ...body, connection_id: 'x' }).success).toBe(false);
  });

  it('rejects lint findings that are objects instead of strings', () => {
    const body = {
      tools: [
        { ...tool, lint_findings: [{ code: 'missing-description', message: 'no description' }] },
      ],
      schema_hash: HASH,
    };
    expect(PreviewConnectorResponse.safeParse(body).success).toBe(false);
  });

  it('rejects an unknown risk class on a tool', () => {
    const body = { tools: [{ ...tool, proposed_class: 'spend-maybe' }], schema_hash: HASH };
    expect(PreviewConnectorResponse.safeParse(body).success).toBe(false);
  });

  it('rejects a tool missing its annotations', () => {
    const withoutAnnotations: Record<string, unknown> = { ...tool };
    delete withoutAnnotations.annotations;
    expect(
      PreviewConnectorResponse.safeParse({ tools: [withoutAnnotations], schema_hash: HASH })
        .success,
    ).toBe(false);
  });
});

describe('RegisterConnectorRequest', () => {
  it('accepts a full registration, with an empty credential handle meaning none', () => {
    expect(RegisterConnectorRequest.parse(register)).toEqual(register);
    expect(RegisterConnectorRequest.safeParse({ ...register, credential_handle: '' }).success).toBe(
      true,
    );
  });

  it('rejects a prefix outside ^[a-z][a-z0-9_]{0,23}$', () => {
    for (const prefix of ['', '1crm', 'CRM', 'crm-x', 'a'.repeat(25), `A${'a'.repeat(23)}`]) {
      expect(RegisterConnectorRequest.safeParse({ ...register, prefix }).success).toBe(false);
    }
    expect(
      RegisterConnectorRequest.safeParse({ ...register, prefix: 'a'.repeat(24) }).success,
    ).toBe(true);
  });

  it('rejects an http url and an empty schema hash', () => {
    expect(
      RegisterConnectorRequest.safeParse({ ...register, url: 'http://connector.example.com' })
        .success,
    ).toBe(false);
    expect(
      RegisterConnectorRequest.safeParse({ ...register, expected_schema_hash: '' }).success,
    ).toBe(false);
    expect(
      RegisterConnectorRequest.safeParse({ ...register, expected_schema_hash: 'not hex!' }).success,
    ).toBe(false);
  });

  it('rejects a risk class outside the four known ones', () => {
    const risk_classes = { lookup: 'delete' };
    expect(RegisterConnectorRequest.safeParse({ ...register, risk_classes }).success).toBe(false);
  });

  it('accepts a connection id with an empty or matching credential handle only', () => {
    const bound = { ...register, credential_handle: '', connection_id: CONN_ID };
    expect(RegisterConnectorRequest.parse(bound)).toEqual(bound);
    const same = { ...bound, credential_handle: `conn.${CONN_ID}` };
    expect(RegisterConnectorRequest.safeParse(same).success).toBe(true);
    for (const bad of [
      { credential_handle: 'user.crm' },
      { credential_handle: 'conn.01HZY3K6V8Q2N4R5S7T9W0X1YA' },
      { connection_id: 'not-a-ulid' },
    ]) {
      expect(RegisterConnectorRequest.safeParse({ ...bound, ...bad }).success).toBe(false);
    }
  });

  it('rejects a missing credential handle and unknown fields', () => {
    const withoutHandle: Record<string, unknown> = { ...register };
    delete withoutHandle.credential_handle;
    expect(RegisterConnectorRequest.safeParse(withoutHandle).success).toBe(false);
    expect(RegisterConnectorRequest.safeParse({ ...register, extra: 1 }).success).toBe(false);
  });
});

describe('RegisterConnectorResponse and ConnectorListItem', () => {
  const tools = [{ id: 'T1', name: 'lookup', version: 1 }];

  it('parse the register response', () => {
    const body = { id: 'C1', tools };
    expect(RegisterConnectorResponse.parse(body)).toEqual(body);
    expect(RegisterConnectorResponse.safeParse({ id: '', tools }).success).toBe(false);
    for (const bad of [
      { version: 0 },
      { version: 1.5 },
      { version: undefined },
      { id: '' },
      { name: '' },
    ]) {
      const body = { id: 'C1', tools: [{ ...tools[0], ...bad }] };
      expect(RegisterConnectorResponse.safeParse(body).success).toBe(false);
    }
  });

  it('parse a list item', () => {
    const item = {
      id: 'C1',
      url: register.url,
      prefix: register.prefix,
      credential_handle: register.credential_handle,
      schema_hash: HASH,
      tools,
    };
    expect(ConnectorListItem.parse(item)).toEqual(item);
    expect(ConnectorListItem.safeParse({ ...item, url: 'http://x.example.com' }).success).toBe(
      false,
    );
    expect(ConnectorListItem.safeParse({ ...item, prefix: '9crm' }).success).toBe(false);
  });
});

describe('CreateConnectionRequest', () => {
  const connect = {
    ...{ name: 'CRM', url: register.url, prefix: register.prefix, api_key: 'fake-key-123' },
    ...{ expected_schema_hash: HASH, risk_classes: register.risk_classes },
  };

  it('accepts a connect body and defaults the header and scheme', () => {
    expect(CreateConnectionRequest.parse(connect)).toEqual({
      ...connect,
      header: 'Authorization',
      scheme: 'Bearer',
    });
    const bare = { ...connect, header: 'X-Api-Key', scheme: '' };
    expect(CreateConnectionRequest.parse(bare)).toEqual(bare);
  });

  it('rejects a key that could break its header, and bad header, scheme, name or url', () => {
    for (const bad of [
      { api_key: '' },
      { api_key: 'fake key' },
      { api_key: 'fake\r\nX-Evil: 1' },
      { api_key: 'k'.repeat(4097) },
      { header: 'X Api' },
      { scheme: 'Bearer ' },
      { name: '  ' },
      { url: 'http://connector.example.com' },
      { credential_handle: 'user.crm' },
    ]) {
      expect(CreateConnectionRequest.safeParse({ ...connect, ...bad }).success).toBe(false);
    }
  });

  it('checks the url untrimmed and keeps it as sent, as zod 3 url() did', () => {
    const padded = { ...connect, url: ` ${register.url}` };
    expect(CreateConnectionRequest.safeParse(padded).success).toBe(false);
    const tabbed = { ...connect, url: `${register.url}\t` };
    expect(CreateConnectionRequest.parse(tabbed).url).toBe(`${register.url}\t`);
  });
});

describe('connection responses never carry the key', () => {
  const item = {
    id: 'C1',
    name: 'CRM',
    auth_kind: 'api_key',
    host: 'connector.example.com',
    status: 'active',
    mcp_server_id: 'S1',
    write_enabled: false,
    listed_id: '',
    pending_changes: 2,
    paused_tools: 1,
    created_at: '2026-11-07T10:00:00.000Z',
  };
  const server = { id: 'S1', tools: [{ id: 'T1', name: 'crm_lookup', version: 1 }] };

  it('parse a connection, a list and a connect response', () => {
    expect(ConnectionItem.parse(item)).toEqual(item);
    expect(ConnectionItem.safeParse({ ...item, write_enabled: undefined }).success).toBe(false);
    expect(ConnectionItem.safeParse({ ...item, listed_id: undefined }).success).toBe(false);
    expect(ConnectionItem.safeParse({ ...item, pending_changes: undefined }).success).toBe(false);
    expect(ConnectionItem.safeParse({ ...item, paused_tools: -1 }).success).toBe(false);
    expect(ConnectionList.parse([{ ...item, mcp_server_id: null }])).toHaveLength(1);
    expect(CreateConnectionResponse.parse({ connection: item, server })).toEqual({
      connection: item,
      server,
    });
  });

  it('reject a key or vault reference anywhere in a response', () => {
    expect(ConnectionItem.safeParse({ ...item, api_key: 'fake' }).success).toBe(false);
    expect(ConnectionItem.safeParse({ ...item, vault_ref: 'v' }).success).toBe(false);
    for (const body of [
      { connection: item, server, api_key: 'fake' },
      { connection: item, server: { ...server, api_key: 'fake' } },
    ]) {
      expect(CreateConnectionResponse.safeParse(body).success).toBe(false);
    }
  });

  it('parse failure bodies naming the failed step', () => {
    const connect = {
      ...{ code: 'connect_failed', message: 'm', failed_step: 'register_server' },
      cleanup_failed: ['delete_credential'],
    };
    expect(ConnectFailureBody.parse(connect)).toEqual(connect);
    expect(ConnectFailureBody.safeParse({ ...connect, failed_step: 'other' }).success).toBe(false);
    const disconnect = {
      ...{ code: 'disconnect_incomplete', message: 'm', failed_step: 'disconnect_server' },
      completed_steps: ['delete_credential'],
    };
    expect(DisconnectFailureBody.parse(disconnect)).toEqual(disconnect);
  });
});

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
