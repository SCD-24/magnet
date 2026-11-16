import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ModelSelectionFixtureName } from '@magnet/api-contract/fixtures';
import * as secrets from '@magnet/api-contract/secrets';
import * as main from './index.js';
import { TOOL_DISPLAY_NAMES } from './tool-catalog.js';

// Type-only self-reference: typecheck fails if the './fixtures' export map entry breaks.
const sampleFixture: ModelSelectionFixtureName = 'set-model.409.json';

describe('computer first-party tool', () => {
  const actions = [
    'move',
    'click',
    'type',
    'key',
    'scroll',
    'exec',
    'exec_root',
    'wait_for',
    'set_value',
    'ui_tree',
    'screenshot',
    'install_packages',
    'start_program',
    'list_programs',
    'program_logs',
    'stop_program',
    'keep_program_awake',
    'wake_when',
    'list_wakes',
    'cancel_wake',
  ];

  it('is a first-party id, a seed and a default grant over the same actions', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('computer');
    const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
    expect(seed?.name).toBe('computer');
    const schema = seed?.schema as { actions: Record<string, { destination: string }> };
    expect(Object.keys(schema.actions)).toEqual([...actions, 'run_job']);
    expect(Object.keys(seed?.riskClasses ?? {})).toEqual([...actions, 'run_job']);
    expect(seed?.riskClasses).toMatchObject({
      screenshot: 'read',
      ui_tree: 'read',
      exec: 'write-reversible',
      exec_root: 'write-irreversible',
      click: 'write-reversible',
      install_packages: 'write-irreversible',
      start_program: 'write-irreversible',
      list_programs: 'read',
      program_logs: 'read',
      stop_program: 'write-reversible',
      keep_program_awake: 'write-reversible',
      wake_when: 'write-reversible',
      list_wakes: 'read',
      cancel_wake: 'write-reversible',
    });
    for (const a of Object.values(schema.actions)) expect(a.destination).toBe('internal:computer');
    const click = schema.actions.click as unknown as {
      input_schema: { properties: Record<string, { type: string }>; required: string[] };
    };
    expect(Object.keys(click.input_schema.properties)).toEqual(['button', 'x', 'y']);
    expect(click.input_schema.properties.x?.type).toBe('integer');
    expect(click.input_schema.properties.y?.type).toBe('integer');
    expect(click.input_schema.required).toEqual(['button']);
    const grant = main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'computer');
    expect(grant).toEqual({ tool_id: 'computer', version: 1, actions });
  });
});

describe('routines first-party tool', () => {
  const actions = ['list', 'create', 'update', 'pause', 'resume', 'delete'];

  it('is a first-party id, a seed and a default grant over the same actions', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('routines');
    const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'routines');
    expect(seed?.name).toBe('routines');
    const schema = seed?.schema as { actions: Record<string, { destination: string }> };
    expect(Object.keys(schema.actions)).toEqual(actions);
    expect(seed?.riskClasses).toEqual({
      list: 'read',
      create: 'write-reversible',
      update: 'write-reversible',
      pause: 'write-reversible',
      resume: 'write-reversible',
      delete: 'write-irreversible',
    });
    for (const a of Object.values(schema.actions)) expect(a.destination).toBe('internal:routines');
    expect(main.ROUTINES_DESTINATION).toBe('internal:routines');
    const grant = main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'routines');
    expect(grant).toEqual({ tool_id: 'routines', version: 1, actions });
  });
});

describe('skills first-party tool', () => {
  it('is a first-party id, a seed and a default grant', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('skills');
    const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'skills');
    expect(seed?.name).toBe('skills');
    const schema = seed?.schema as {
      actions: Record<string, { destination: string; input_schema: Record<string, unknown> }>;
    };
    expect(Object.keys(schema.actions)).toEqual(['read', 'propose']);
    expect(schema.actions.read?.destination).toBe('internal:skills');
    expect(schema.actions.read?.input_schema).toMatchObject({
      required: ['name'],
      additionalProperties: false,
    });
    expect(seed?.riskClasses).toEqual({ read: 'read', propose: 'write-reversible' });
    expect(main.SKILLS_DESTINATION).toBe('internal:skills');
    const grant = main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'skills');
    expect(grant).toEqual({ tool_id: 'skills', version: 1, actions: ['read', 'propose'] });
  });
});

describe('rooms first-party tool', () => {
  const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'rooms');
  const schema = seed?.schema as {
    allowed_domains: string[];
    actions: Record<string, { destination: string; input_schema: Record<string, unknown> }>;
  };

  it('is a first-party id, a seed and a default grant over list, read and post', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('rooms');
    expect(seed).toMatchObject({ name: 'rooms', kind: 'builtin' });
    expect(seed?.riskClasses).toEqual({ list: 'read', read: 'read', post: 'write-reversible' });
    expect(main.ROOMS_DESTINATION).toBe('internal:rooms');
    expect(main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'rooms')).toEqual({
      tool_id: 'rooms',
      version: 1,
      actions: ['list', 'read', 'post'],
    });
    expect(TOOL_DISPLAY_NAMES.rooms).toBe('Rooms');
  });

  it('lists with no input, reads with a bounded limit and cursor, and posts bounded text', () => {
    expect(schema.allowed_domains).toEqual(['internal:rooms']);
    expect(Object.keys(schema.actions)).toEqual(['list', 'read', 'post']);
    expect(schema.actions.post?.input_schema).toMatchObject({
      properties: {
        room_id: { type: 'string' },
        text: { type: 'string', minLength: 1, maxLength: main.ROOMS_POST_MAX_CHARS },
      },
      required: ['room_id', 'text'],
      additionalProperties: false,
    });
    for (const a of Object.values(schema.actions)) expect(a.destination).toBe('internal:rooms');
    expect(schema.actions.list?.input_schema).toMatchObject({
      properties: {},
      additionalProperties: false,
    });
    const read = schema.actions.read?.input_schema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { minimum?: number; maximum?: number }>;
    };
    expect(read.required).toEqual(['room_id']);
    expect(read.additionalProperties).toBe(false);
    expect(Object.keys(read.properties)).toEqual(['room_id', 'limit', 'before']);
    expect(read.properties.limit).toMatchObject({ minimum: 1, maximum: 50 });
  });
});

describe('secrets first-party tool', () => {
  const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'secrets');
  const schema = seed?.schema as {
    allowed_domains: string[];
    actions: Record<string, { destination: string; input_schema: Record<string, unknown> }>;
  };
  const props = schema.actions.request?.input_schema.properties as Record<
    string,
    { pattern?: string; enum?: string[]; maxLength?: number }
  >;
  const nameRe = new RegExp(props.name?.pattern ?? '^$');

  it('is a first-party id, a seed with its own risk classes, and a default grant over request and list', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('secrets');
    expect(seed).toMatchObject({ name: 'secrets', kind: 'builtin' });
    expect(seed?.riskClasses).toEqual({ request: 'write-reversible', list: 'read' });
    const grant = main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'secrets');
    expect(grant).toEqual({ tool_id: 'secrets', version: 1, actions: ['request', 'list'] });
    expect(TOOL_DISPLAY_NAMES.secrets).toBe('Secrets');
  });

  it('requests a secret for one host and lists them with no input', () => {
    expect(main.SECRETS_DESTINATION).toBe('internal:secrets');
    expect(schema.allowed_domains).toEqual(['internal:secrets']);
    expect(Object.keys(schema.actions)).toEqual(['request', 'list']);
    for (const a of Object.values(schema.actions)) expect(a.destination).toBe('internal:secrets');
    expect(schema.actions.request?.input_schema).toMatchObject({
      required: ['name', 'host', 'scheme', 'reason'],
      additionalProperties: false,
    });
    expect(schema.actions.list?.input_schema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
  });

  it.each(['a', 'my-key-1', 'a'.repeat(40)])('accepts the name %s', (name) => {
    expect(nameRe.test(name)).toBe(true);
  });

  it.each(['', 'A', 'my_key', 'has space', 'a'.repeat(41)])('rejects the name %j', (name) => {
    expect(nameRe.test(name)).toBe(false);
  });

  it('routes by up to 8 path prefixes, can pin to one agent, and list shows usable_by_you', () => {
    const p = schema.actions.request?.input_schema.properties as Record<string, object>;
    expect(p.path_prefixes).toMatchObject({ type: 'array', maxItems: 8 });
    expect(p.only_this_agent).toMatchObject({ type: 'boolean' });
    expect(JSON.stringify(schema.actions.list)).toMatch(/path prefixes.*usable_by_you/);
  });

  it('offers the three schemes and caps the reason at 500 characters', () => {
    expect(props.scheme?.enum).toEqual(['bearer', 'basic', 'header']);
    expect(props.reason).toMatchObject({ maxLength: 500 });
  });
});

describe('secrets HTTP schemas', () => {
  const { CreateSecretRequest, SetSecretValueRequest } = secrets;
  const base = { name: 'github', host: 'api.github.com', scheme: 'bearer', value: 'ghp_example' };
  const LONGEST_HOST = ['a'.repeat(63), 'a'.repeat(62), 'a'].join('.');
  const OVER_LONGEST_HOST = ['a'.repeat(63), 'a'.repeat(63), 'a'].join('.');

  it('accepts a bearer, basic or header body with the fields its scheme takes', () => {
    expect(CreateSecretRequest.safeParse(base).success).toBe(true);
    expect(
      CreateSecretRequest.safeParse({ ...base, scheme: 'basic', username: 'ci' }).success,
    ).toBe(true);
    expect(
      CreateSecretRequest.safeParse({ ...base, scheme: 'header', header: 'X-Api-Key' }).success,
    ).toBe(true);
  });

  it('accepts the longest name, host and value', () => {
    const longest = { ...base, name: 'a'.repeat(40), host: LONGEST_HOST, value: 'x'.repeat(8192) };
    expect(CreateSecretRequest.safeParse(longest).success).toBe(true);
  });

  it.each([
    ['uppercase name', { name: 'GitHub' }],
    ['underscore in name', { name: 'git_hub' }],
    ['name over 40 characters', { name: 'a'.repeat(41) }],
    ['host with a port', { host: 'api.github.com:443' }],
    ['uppercase host', { host: 'API.github.com' }],
    ['wildcard host', { host: '*.github.com' }],
    ['IPv4 address as host', { host: '10.0.0.1' }],
    ['host over 128 characters', { host: OVER_LONGEST_HOST }],
    ['unknown scheme', { scheme: 'digest' }],
    ['header on bearer', { header: 'X-Api-Key' }],
    ['username on bearer', { username: 'ci' }],
    ['header scheme without a header', { scheme: 'header' }],
    ['header named Host', { scheme: 'header', header: 'Host' }],
    ['header named Cookie', { scheme: 'header', header: 'Cookie' }],
    ['header named Proxy-Authorization', { scheme: 'header', header: 'Proxy-Authorization' }],
    ['header with a space', { scheme: 'header', header: 'X Key' }],
    ['basic without a username', { scheme: 'basic' }],
    ['basic username with a colon', { scheme: 'basic', username: 'a:b' }],
    ['empty value', { value: '' }],
    ['value over 8192 characters', { value: 'x'.repeat(8193) }],
    ['value with a control character', { value: 'ab\u0001' }],
    ['unknown field', { reason: 'not on this body' }],
  ])('rejects a create body with %s', (_label, patch) => {
    expect(CreateSecretRequest.safeParse({ ...base, ...patch }).success).toBe(false);
  });

  it.each([
    ['a single character', 'x'],
    ['the longest value', 'x'.repeat(8192)],
  ])('sets a value of %s', (_label, value) => {
    expect(SetSecretValueRequest.safeParse({ value }).success).toBe(true);
  });

  it.each([
    ['an empty value', ''],
    ['a value over 8192 characters', 'x'.repeat(8193)],
    ['a value with a newline', 'ab\n'],
  ])('rejects a set body with %s', (_label, value) => {
    expect(SetSecretValueRequest.safeParse({ value }).success).toBe(false);
  });
});

describe('main entry is browser-safe', () => {
  it('does not export the node-only fixture loader', () => {
    const keys = Object.keys(main);
    for (const name of [
      'loadModelSelectionFixture',
      'listModelSelectionFixtureFiles',
      'MODEL_SELECTION_FIXTURES',
    ]) {
      expect(keys).not.toContain(name);
    }
  });

  it('exports only zod schemas and plain-data constants at runtime', () => {
    const plainConstants = new Set([
      'VM_BASE_COMMANDS',
      'VM_NOT_INSTALLED',
      'VM_FACTS',
      'ROOT_FACTS',
      'COMPUTER_VIEW_TICKET_TTL_SECONDS',
      'COMPUTER_MAX_VIEWERS',
      'COMPUTER_SETTINGS_MAX_VERSION',
      'COMPUTER_VCPUS_LIMIT',
      'COMPUTER_MEM_MIB_LIMIT',
      'COMPUTER_WORKSPACE_GIB_LIMIT',
      'COMPUTER_SIZE_FAILURE_REASONS',
      'COMPUTER_SIZE_REFUSALS',
      'COMPUTER_RESTART_REFUSALS',
      'PACKAGE_NAME_PATTERN',
      'COMPUTER_STREAM_BEARER_PROTOCOL',
      'ComputerStreamClose',
      'AGENT_USAGE_DEFAULT_DAYS',
      'AGENT_USAGE_MAX_DAYS',
      'AGENT_BUDGET_DEFAULT_TIMEZONE',
      'AGENT_BUDGET_MAX_TIMEZONE_LENGTH',
      'AGENT_BUDGET_MAX_VERSION',
      'AGENT_MEMORY_KINDS',
      'AGENT_MEMORY_MAX_CONTENT_CHARS',
      'AGENT_MEMORY_MAX_ITEMS',
      'AGENT_MEMORY_MAX_PAGE_SIZE',
      'AGENT_MEMORY_MAX_VERSION',
      'AGENT_DELEGATES_MAX_TARGETS',
      'AGENT_DELEGATES_MAX_VERSION',
      'AGENT_TOOLS_MAX_TOOLS',
      'AGENT_TOOLS_MAX_ACTIONS',
      'AGENT_TOOLS_MAX_VERSION',
      'AGENT_TOOLS_GET_FIXTURE',
      'AGENT_TOOLS_PUT_FIXTURE',
      'AGENT_THREADS_DEFAULT_LIMIT',
      'AGENT_THREADS_MAX_LIMIT',
      'AGENT_ARCHIVE_MAX_VERSION',
      'AGENT_TITLE_MAX',
      'AGENT_INSTRUCTIONS_MAX',
      'FIRST_PARTY_TOOL_IDS',
      'DEFAULT_AGENT_TOOLS',
      'WEB_SEARCH_DESTINATION',
      'WEB_SEARCH_CREDENTIAL_HANDLE',
      'FILES_DESTINATION',
      'COMPUTER_DESTINATION',
      'ROUTINES_DESTINATION',
      'SKILLS_DESTINATION',
      'SECRETS_DESTINATION',
      'ROOMS_DESTINATION',
      'ROOMS_READ_DEFAULT_LIMIT',
      'ROOMS_READ_MAX_LIMIT',
      'ROOMS_POST_MAX_CHARS',
      'FIRST_PARTY_TOOL_SEEDS',
      'WEB_SEARCH_CONNECTION',
      'WEB_SEARCH_MAX_KEY_LENGTH',
      'WEB_SEARCH_DELETE_STATUS',
      'WEB_SEARCH_ERROR_CODES',
      'WEB_SEARCH_STATUS_FIXTURE',
      'WEB_SEARCH_CONNECTED_FIXTURE',
      'WEB_SEARCH_PUT_FIXTURE',
      'WEB_SEARCH_PUT_RESPONSE_FIXTURE',
      'BROADCAST_HANDLES',
      'RESERVED_HANDLES',
      'SECRET_MAX_PATH_PREFIXES',
      'FOLDED_HOSTS',
    ]);
    // Pure, browser-safe helpers; every other function export stays forbidden.
    const pureFunctions = new Set([
      'isReservedHandle',
      'zod3MaxItems',
      'normalizePrefix',
      'routingConflict',
      'pathSegments',
      'selectRoute',
    ]);
    for (const [name, value] of Object.entries(main)) {
      if (pureFunctions.has(name)) {
        expect(typeof value, `${name} is not a function`).toBe('function');
        continue;
      }
      if (plainConstants.has(name)) {
        expect(typeof value, `${name} is not plain data`).not.toBe('function');
        continue;
      }
      expect(value instanceof z.ZodType, `${name} is not a zod schema`).toBe(true);
    }
    expect(sampleFixture).toBe('set-model.409.json');
  });

  it('does not import node builtins', () => {
    for (const file of [
      './index.ts',
      './model-selection.ts',
      './errors.ts',
      './agent-messages.ts',
    ]) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from '(node:|fs'|path'|url')/);
    }
  });
});
