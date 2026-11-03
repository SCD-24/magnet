import { describe, expect, it } from 'vitest';
import {
  AgentRole,
  BROADCAST_HANDLES,
  CreateAgentRequest,
  HandleInput,
  RESERVED_HANDLES,
  isReservedHandle,
} from './index.js';

const valid = { handle: 'alice-dev', title: 'Dev', role: 'dev' };
const parses = (body: unknown): boolean => CreateAgentRequest.safeParse(body).success;
const MAX_HANDLE = 32;
const MAX_TITLE = 80;

describe('HandleInput', () => {
  it.each(['alice-dev', '@alice-dev', 'ALICE-Dev', 'a1b', 'a'.repeat(MAX_HANDLE), '123'])(
    'accepts %s',
    (raw) => {
      expect(HandleInput.safeParse(raw).success).toBe(true);
    },
  );

  it.each([
    'a b',
    'alice_dev',
    'ab',
    '@ab',
    'a'.repeat(MAX_HANDLE + 1),
    '-alice',
    'alice-',
    '@-alice',
    '',
    '@',
    '@@alice',
    'alice!',
  ])('rejects %j with a custom issue', (raw) => {
    const result = HandleInput.safeParse(raw);
    expect(result.success).toBe(false);
    expect(result.success ? [] : result.error.issues.map((i) => i.code)).toEqual(['custom']);
  });

  it('normalizes to the lowercase @-prefixed registry form', () => {
    expect(HandleInput.parse('Alice-Dev')).toBe('@alice-dev');
    expect(HandleInput.parse('@alice-dev')).toBe('@alice-dev');
  });

  it('rejects non-strings with a type issue', () => {
    const result = HandleInput.safeParse(5);
    expect(result.success ? [] : result.error.issues.map((i) => i.code)).toEqual(['invalid_type']);
  });

  it.each(['here', '@here', 'HERE', '@Everyone', 'everyone', 'ALL', '@all'])(
    'rejects reserved %j with a custom issue',
    (raw) => {
      const result = HandleInput.safeParse(raw);
      expect(result.success).toBe(false);
      expect(result.success ? [] : result.error.issues.map((i) => i.code)).toEqual(['custom']);
    },
  );

  it.each(['heres', '@here-bot', 'everyone1', 'allison', 'all-hands'])(
    'accepts look-alike %j',
    (raw) => {
      expect(HandleInput.safeParse(raw).success).toBe(true);
    },
  );
});

describe('reserved handles', () => {
  it('lists the broadcast tokens in registry form', () => {
    expect(BROADCAST_HANDLES).toEqual(['here', 'everyone', 'all']);
    expect(RESERVED_HANDLES).toEqual(['@here', '@everyone', '@all']);
  });

  it.each(['@everyone', 'ALL', 'here'])('treats %j as reserved', (raw) => {
    expect(isReservedHandle(raw)).toBe(true);
  });

  it.each(['@herE-x', '@heres', '@all1', 'everyone-bot', ' here', ''])(
    'does not treat %j as reserved',
    (raw) => {
      expect(isReservedHandle(raw)).toBe(false);
    },
  );
});

describe('AgentRole', () => {
  it('lists the six roles', () => {
    expect(AgentRole.options).toEqual(['coordinator', 'dev', 'design', 'qa', 'pm', 'custom']);
  });

  it('rejects an unknown role', () => {
    expect(parses({ ...valid, role: 'admin' })).toBe(false);
  });
});

describe('CreateAgentRequest', () => {
  it('accepts a minimal body and a full body', () => {
    expect(parses({ handle: 'alice-dev', role: 'custom' })).toBe(true);
    expect(parses({ ...valid, provider: 'anthropic', model: 'claude-sonnet-4-5' })).toBe(true);
  });

  it('returns the normalized handle', () => {
    expect(CreateAgentRequest.parse({ ...valid, handle: 'Alice-Dev' }).handle).toBe('@alice-dev');
  });

  it('requires handle and exactly one of role and template', () => {
    expect(parses({ role: 'dev' })).toBe(false);
    expect(parses({ handle: 'alice-dev' })).toBe(false);
    expect(parses({ handle: 'alice-dev', template: 'assistant' })).toBe(true);
    expect(parses({ handle: 'alice-dev', template: 'custom-01HZX0000000000000000000AA' })).toBe(
      true,
    );
    expect(parses({ ...valid, template: 'dev' })).toBe(false);
    expect(parses({ handle: 'alice-dev', template: 'custom' })).toBe(false);
    expect(parses({ handle: 'alice-dev', template: 'custom-x' })).toBe(false);
  });

  it('rejects unknown keys, including user_id and owner_id', () => {
    expect(parses({ ...valid, user_id: 'x' })).toBe(false);
    expect(parses({ ...valid, owner_id: 'x' })).toBe(false);
    expect(parses({ ...valid, extra: 1 })).toBe(false);
  });

  it('bounds title to 1..80 characters', () => {
    expect(parses({ ...valid, title: '' })).toBe(false);
    expect(parses({ ...valid, title: 't'.repeat(MAX_TITLE + 1) })).toBe(false);
    expect(parses({ ...valid, title: 't'.repeat(MAX_TITLE) })).toBe(true);
  });

  it('bounds model to 256 characters and rejects non-string provider', () => {
    expect(parses({ ...valid, provider: 'openai', model: 'm'.repeat(257) })).toBe(false);
    expect(parses({ ...valid, provider: 5, model: 'x' })).toBe(false);
  });
});
