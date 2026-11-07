import { describe, expect, it } from 'vitest';
import {
  ConnectorListItem,
  PreviewConnectorRequest,
  PreviewConnectorResponse,
  RegisterConnectorRequest,
  RegisterConnectorResponse,
} from './connectors.js';

const HASH = 'a1b2c3d4e5f60718';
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

  it('rejects a credential handle that is not empty or user-prefixed', () => {
    for (const credential_handle of ['cred:crm', 'user.', 'user. crm', 'user.a b', 'USER.crm']) {
      expect(
        PreviewConnectorRequest.safeParse({ url: register.url, credential_handle }).success,
      ).toBe(false);
    }
  });

  it('rejects unknown fields', () => {
    expect(PreviewConnectorRequest.safeParse({ url: register.url, extra: 1 }).success).toBe(false);
  });
});

describe('PreviewConnectorResponse', () => {
  it('parses a preview with its tools and schema hash', () => {
    const body = { tools: [tool], schema_hash: HASH };
    expect(PreviewConnectorResponse.parse(body)).toEqual(body);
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
