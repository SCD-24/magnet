import { describe, expect, it } from 'vitest';
import * as main from './index.js';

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
    'read_page',
  ];

  it('is a first-party id, a seed and a default grant over the same actions', () => {
    expect(main.FIRST_PARTY_TOOL_IDS).toContain('computer');
    const seed = main.FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
    expect(seed?.name).toBe('computer');
    const schema = seed?.schema as { actions: Record<string, { destination: string }> };
    const seeded = actions.flatMap((a) => (a === 'read_page' ? ['run_job', a] : [a]));
    expect(Object.keys(schema.actions)).toEqual(seeded);
    expect(Object.keys(seed?.riskClasses ?? {})).toEqual(seeded);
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
      read_page: 'read',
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
