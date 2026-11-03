import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ModelSelectionFixtureName } from '@magnet/api-contract/fixtures';
import * as main from './index.js';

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
    'wait_for',
    'set_value',
    'ui_tree',
    'screenshot',
    'install_packages',
  ];

  it('is a first-party id, a seed and a default grant over the same actions', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('computer');
    const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
    expect(seed?.name).toBe('computer');
    const schema = seed?.schema as { actions: Record<string, { destination: string }> };
    expect(Object.keys(schema.actions)).toEqual(actions);
    expect(Object.keys(seed?.riskClasses ?? {})).toEqual(actions);
    expect(seed?.riskClasses).toMatchObject({
      screenshot: 'read',
      ui_tree: 'read',
      exec: 'write-reversible',
      click: 'write-reversible',
      install_packages: 'write-irreversible',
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
  it('is a read-only first-party id, a seed and a default grant', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('skills');
    const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'skills');
    expect(seed?.name).toBe('skills');
    const schema = seed?.schema as {
      actions: Record<string, { destination: string; input_schema: Record<string, unknown> }>;
    };
    expect(Object.keys(schema.actions)).toEqual(['read']);
    expect(schema.actions.read?.destination).toBe('internal:skills');
    expect(schema.actions.read?.input_schema).toMatchObject({
      required: ['name'],
      additionalProperties: false,
    });
    expect(seed?.riskClasses).toEqual({ read: 'read' });
    expect(main.SKILLS_DESTINATION).toBe('internal:skills');
    const grant = main.DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'skills');
    expect(grant).toEqual({ tool_id: 'skills', version: 1, actions: ['read'] });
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
      'COMPUTER_VIEW_TICKET_TTL_SECONDS',
      'COMPUTER_MAX_VIEWERS',
      'COMPUTER_SETTINGS_MAX_VERSION',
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
    ]);
    // Pure, browser-safe helpers; every other function export stays forbidden.
    const pureFunctions = new Set(['isReservedHandle']);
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
