import { describe, expect, it } from 'vitest';
// Relative import: agent-worker does not depend on @magnet/api-contract, and the module
// only has a type-level import, so it loads without pulling the package in.
import { FIRST_PARTY_TOOL_SEEDS } from '../../../../packages/api-contract/src/first-party-tools.js';
import { inputProblem } from './arguments.js';

interface ActionSchema {
  input_schema: Record<string, unknown>;
}

const schemaOf = (toolId: string, action: string): unknown => {
  const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === toolId);
  const actions = seed?.schema.actions as Record<string, ActionSchema> | undefined;
  const found = actions?.[action];
  if (!found) throw new Error(`no seeded schema for ${toolId}.${action}`);
  return found.input_schema;
};

const PLAN_ID = '01J00000000000000000000000';
const SHA = 'a'.repeat(40);
const CHECK = { command: 'make test', exit_code: 0 };

const allActions = FIRST_PARTY_TOOL_SEEDS.flatMap((seed) =>
  Object.entries(seed.schema.actions as Record<string, ActionSchema>).map(
    ([action, a]) => [seed.id, action, a.input_schema] as const,
  ),
);

describe('seeded first-party tool input schemas', () => {
  it('every action closes its schema with additionalProperties:false', () => {
    expect(allActions.length).toBeGreaterThan(0);
    for (const [, , schema] of allActions) {
      expect(schema.additionalProperties).toBe(false);
    }
  });

  it.each(allActions.map(([id, action]) => [id, action]))(
    '%s.%s rejects an unknown extra property',
    (id, action) => {
      const valid = VALID[`${id}.${action}`];
      expect(valid).toBeDefined();
      expect(inputProblem(schemaOf(id, action), { ...valid, bogus: 1 })).toBeDefined();
    },
  );

  const VALID: Record<string, Record<string, unknown>> = {
    'web_fetch.fetch': { url: 'https://example.com', json_path: 'items[*].{id,name}' },
    'web_search.search': { query: 'x' },
    'files.read': { path: 'a.txt', max_chars: 24000 },
    'files.view': { path: 'uploads/t/a.png', version: 1, sha256: 'a'.repeat(64) },
    'files.list': {},
    'files.write': { path: 'a.txt', content: 'hi' },
    'files.delete': { path: 'a.txt' },
    'files.grep': { pattern: 'x', max_results: 5 },
    'files.glob': { pattern: '**/*.md', max_results: 5 },
    'files.edit': { path: 'a.txt', old_string: 'a', new_string: 'b' },
    'computer.move': { x: 1, y: 2 },
    'computer.click': { button: '1' },
    'computer.type': { text: 'hi' },
    'computer.key': { combo: 'ctrl+l' },
    'computer.scroll': { direction: 'down' },
    'computer.exec': { command: 'ls', timeout_s: 5 },
    'computer.exec_root': { command: 'dpkg -i /tmp/a.deb', timeout_s: 60 },
    'computer.wait_for': { text: 'Saved', timeout_s: 5, gone: true },
    'computer.set_value': { x: 10, y: 20, value: '42' },
    'computer.ui_tree': {},
    'computer.screenshot': {},
    'computer.install_packages': { packages: ['htop'] },
    'computer.start_program': { name: 'web', command: 'python3 -m http.server 8000' },
    'computer.list_programs': {},
    'computer.program_logs': { name: 'web', tail_lines: 50 },
    'computer.stop_program': { name: 'web' },
    'computer.keep_program_awake': { name: 'web', minutes: 60 },
    'computer.wake_when': { note: 'Check the build.' },
    'computer.list_wakes': {},
    'computer.cancel_wake': { wake_id: 'w1' },
    'computer.run_job': { name: 'build', command: 'make test' },
    'computer.read_page': { url: 'https://example.com' },
    'routines.list': {},
    'routines.create': { name: 'n', cron: '0 9 * * *', timezone: 'UTC', prompt: 'p' },
    'routines.update': { routine_id: 'r', name: 'n' },
    'routines.pause': { routine_id: 'r' },
    'routines.resume': { routine_id: 'r' },
    'routines.delete': { routine_id: 'r' },
    'skills.read': { name: 'code-review' },
    'skills.propose': {
      key: 'code-review',
      name: 'Code review',
      description: 'Use when reviewing a diff.',
      instructions: 'Read the diff first.',
      kind: 'update',
    },
    'secrets.request': {
      ...{ name: 'github', host: 'api.github.com', scheme: 'bearer', reason: 'read repos' },
    },
    'secrets.list': {},
    'secrets.send': { secret: 'github', method: 'POST', url: 'https://a.b/x', body: { a: 1 } },
    'rooms.list': {},
    'rooms.read': { room_id: 'r', limit: 20, before: 'm' },
    'rooms.post': { room_id: 'r', text: 'hi' },
    'plan.create': { repo: '~/repo', request: 'r', goal: 'g' },
    'plan.show': { repo: '~/repo' },
    'plan.update': { plan: PLAN_ID },
    'plan.task': { plan: PLAN_ID, op: 'start', ids: ['t1'] },
    'plan.verify': { plan: PLAN_ID, scope: 'plan', repo_path: '~/repo' },
    'plan.review': { plan: PLAN_ID, commit: SHA },
    'plan.record_review': { verdict: 'pass', summary: 's', findings: [] },
    'plan.finding': { plan: PLAN_ID, op: 'resolve', ids: [PLAN_ID] },
    'plan.map': { op: 'read', repo: '~/repo' },
    'plan.checks': {
      plan: PLAN_ID,
      repo_path: '~/repo',
      checks: [{ id: 'unit', tier: 'fast', command: 'make test' }],
    },
    'plan.ship': { plan: PLAN_ID },
    'plan.state': { plan: PLAN_ID, to: 'pause' },
    'plan.note': { plan: PLAN_ID, text: 'n' },
    'plan.decision': { plan: PLAN_ID, kind: 'scope', text: 'd' },
    'memory.search': { query: 'trip notes', sources: ['memory', 'history'] },
    'ask_user.ask': { question: 'Which branch?', options: [{ id: 'a', label: 'main' }] },
    'work_item.create': { title: 'Fix the parser', ref: { kind: 'git_commit', value: SHA } },
    'work_item.show': { item: PLAN_ID },
    'work_item.list': {},
    'work_item.fact': { item: PLAN_ID, claim: 'c', source: 'relayed', relayed_from: '@dev' },
    'work_item.state': { item: PLAN_ID, to: 'waiting', waiting_on: '@lead', expect_rev: 2 },
    'work_item.handoff': { item: PLAN_ID, agent: '@reviewer', state: 'open' },
    'work_item.update': { item: PLAN_ID, ref: null },
    'resolve_link.resolve': { url: 'https://lnkd.in/abc' },
    'linkedin_jobs.search': { keywords: 'data engineer' },
    'linkedin_jobs.read': { job_url: '3900000000' },
  };

  it('accepts a runtime-run and a self-run plan.verify, and rejects no scope', () => {
    const verify = schemaOf('plan', 'verify');
    const runtimeRun = { plan: PLAN_ID, scope: 'wave', wave: 1, repo_path: '~/repo' };
    expect(inputProblem(verify, runtimeRun)).toBeUndefined();
    const selfRun = { plan: PLAN_ID, scope: 'plan', commit: SHA, checks: [CHECK] };
    expect(inputProblem(verify, selfRun)).toBeUndefined();
    expect(inputProblem(verify, { plan: PLAN_ID, repo_path: '~/repo' })).toBeDefined();
  });

  it('accepts a plan.ship with a pr report and rejects an unknown state or a short head sha', () => {
    const ship = schemaOf('plan', 'ship');
    const pr = {
      state: 'merged',
      checks: 'passed',
      head_sha: SHA,
      summary: 'merged, checks green',
    };
    expect(inputProblem(ship, { plan: PLAN_ID, pr })).toBeUndefined();
    expect(inputProblem(ship, { plan: PLAN_ID, pr: { ...pr, state: 'draft' } })).toBeDefined();
    expect(
      inputProblem(ship, { plan: PLAN_ID, pr: { ...pr, head_sha: 'a'.repeat(41) } }),
    ).toBeDefined();
  });

  it('accepts click with and without coordinates', () => {
    const click = schemaOf('computer', 'click');
    expect(inputProblem(click, { button: '1', x: 10, y: 20 })).toBeUndefined();
    expect(inputProblem(click, { button: '1' })).toBeUndefined();
  });

  it('declares start_program desktop as an optional boolean that needs approval and excludes display', () => {
    const start = schemaOf('computer', 'start_program') as {
      properties: Record<string, { type?: string; description?: string }>;
      required: string[];
    };
    const props = start.properties;
    expect(props['desktop']?.type).toBe('boolean');
    expect(props['desktop']?.description).toMatch(/approval/i);
    expect(props['desktop']?.description).toMatch(/display/);
    expect(start.required).not.toContain('desktop');
    const base = { name: 'web', command: 'ls' };
    expect(inputProblem(start, { ...base, desktop: true })).toBeUndefined();
    expect(inputProblem(start, { ...base, desktop: 'yes' })).toBeDefined();
  });

  it.each(['exec', 'exec_root'])(
    'bounds computer.%s timeout_s to 1..600, as token-verify does',
    (action) => {
      const schema = schemaOf('computer', action);
      const call = (timeout_s: number) => ({ command: 'ls', timeout_s });
      for (const ok of [1, 600]) expect(inputProblem(schema, call(ok))).toBeUndefined();
      for (const bad of [0, 601]) expect(inputProblem(schema, call(bad))).toBeDefined();
    },
  );

  it('declares start_program keep_awake_minutes as an optional integer', () => {
    const start = schemaOf('computer', 'start_program') as {
      properties: Record<string, { type?: string }>;
      required: string[];
    };
    expect(start.properties['keep_awake_minutes']?.type).toBe('integer');
    expect(start.required).not.toContain('keep_awake_minutes');
    const base = { name: 'web', command: 'ls' };
    expect(inputProblem(start, { ...base, keep_awake_minutes: 30 })).toBeUndefined();
    expect(inputProblem(start, { ...base, keep_awake_minutes: 10 })).toBeUndefined();
  });

  it('accepts exec with cwd, safe and net', () => {
    const exec = schemaOf('computer', 'exec');
    const base = { command: 'ls', timeout_s: 5, cwd: '~/repo' };
    expect(inputProblem(exec, { ...base, safe: true })).toBeUndefined();
    expect(inputProblem(exec, { ...base, net: 'registries' })).toBeUndefined();
  });

  it('accepts run_job with minutes, cwd and net, and classes it write-reversible', () => {
    const job = {
      name: 'build',
      command: 'npm ci',
      minutes: 120,
      cwd: '~/repo',
      net: 'registries',
    };
    expect(inputProblem(schemaOf('computer', 'run_job'), job)).toBeUndefined();
    const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
    expect(seed?.riskClasses['run_job']).toBe('write-reversible');
  });

  it('accepts wake_when with a timeout and a program', () => {
    const wake = schemaOf('computer', 'wake_when');
    const full = { note: 'n', timeout_minutes: 240, program: 'web' };
    expect(inputProblem(wake, full)).toBeUndefined();
  });

  it.each([
    ['files.read', { path: '~/repo/a.ts' }],
    ['files.write', { path: '~/repo/a.ts', content: 'x', expected_sha256: 'a'.repeat(64) }],
    ['files.delete', { path: '~/repo/a.ts', expected_sha256: 'a'.repeat(64) }],
    [
      'files.edit',
      {
        path: '~/repo/a.ts',
        expected_sha256: 'a'.repeat(64),
        edits: [{ old_string: 'a', new_string: 'b' }],
      },
    ],
    ['files.edit', { path: '~/repo/a.ts', edits: [{ old_string: 'a', new_string: '' }] }],
  ] as const)('%s accepts home-path input %j', (key, input) => {
    const [id, action] = key.split('.') as [string, string];
    expect(inputProblem(schemaOf(id, action), input)).toBeUndefined();
  });

  it.each([
    ['files.write', { path: '~/a', content: 'x', expected_sha256: 'a'.repeat(63) }],
    ['files.delete', { path: '~/a', expected_sha256: 'A'.repeat(64) }],
    ['files.edit', { path: '~/a', expected_sha256: 'zz' }],
    ['files.edit', { path: '~/a', edits: [] }],
    ['files.edit', { path: '~/a', edits: [{ old_string: 'a' }] }],
    ['files.edit', { path: '~/a', edits: [{ old_string: 'a', new_string: 'b', extra: 1 }] }],
    ['files.edit', { path: '~/a', new_string: 'b' }],
  ] as const)('%s rejects home-path input %j', (key, input) => {
    const [id, action] = key.split('.') as [string, string];
    expect(inputProblem(schemaOf(id, action), input)).toBeDefined();
  });

  it('has a valid sample for every seeded action', () => {
    expect(Object.keys(VALID).sort()).toEqual(allActions.map(([i, a]) => `${i}.${a}`).sort());
  });

  it.each(Object.entries(VALID))('%s accepts minimal valid input', (key, input) => {
    const [id, action] = key.split('.') as [string, string];
    expect(inputProblem(schemaOf(id, action), input)).toBeUndefined();
  });

  it.each([
    ['web_fetch.fetch', {}],
    ['web_search.search', {}],
    ['files.read', {}],
    ['files.view', { path: 'uploads/t/a.png' }],
    ['files.view', { path: 'uploads/t/a.png', version: 1 }],
    ['files.write', {}],
    ['files.write', { path: 'a.txt' }],
    ['files.delete', {}],
    ['files.grep', {}],
    ['files.glob', {}],
    ['files.edit', { path: 'a.txt', old_string: 'a' }],
    ['computer.exec', {}],
    ['computer.exec_root', {}],
    ['computer.exec_root', { command: 'ls' }],
    ['computer.move', { x: 1 }],
    ['computer.click', {}],
    ['skills.propose', { key: 'a', name: 'n', description: 'd', instructions: 'i' }],
    ['skills.propose', { name: 'n', description: 'd', instructions: 'i', kind: 'new' }],
    ['computer.start_program', { name: 'web' }],
    ['computer.start_program', { command: 'ls' }],
    ['computer.program_logs', {}],
    ['computer.stop_program', {}],
    ['computer.keep_program_awake', {}],
    ['computer.keep_program_awake', { minutes: 60 }],
    ['computer.keep_program_awake', { name: 'web' }],
    ['computer.wake_when', { timeout_minutes: 60 }],
    ['computer.cancel_wake', {}],
    ['computer.run_job', { name: 'build' }],
    ['routines.create', { name: 'n' }],
    ['routines.update', { routine_id: 'r' }],
    ['routines.pause', {}],
    ['routines.delete', {}],
    ['plan.create', { repo: '~/repo', request: 'r' }],
    ['memory.search', { query: 'x' }],
    ['memory.search', { sources: ['memory'] }],
    ['ask_user.ask', { question: 'q' }],
    ['ask_user.ask', { options: [{ id: 'a', label: 'A' }] }],
    ['ask_user.ask', { question: 'q', options: [{ id: 'a' }] }],
  ] as const)('%s rejects missing required fields %j', (key, input) => {
    const [id, action] = key.split('.') as [string, string];
    expect(inputProblem(schemaOf(id, action), input)).toBeDefined();
  });

  it.each([
    ['web_fetch.fetch', { url: 1 }],
    ['web_search.search', { query: 1 }],
    ['web_search.search', { query: 'x', count: '5' }],
    ['files.read', { path: 1 }],
    ['files.view', { path: 'uploads/a', version: '1', sha256: 'a'.repeat(64) }],
    ['files.view', { path: 'uploads/a', version: 1, sha256: 1 }],
    ['files.write', { path: 'a', content: 1 }],
    ['computer.click', { button: '1', x: 1.5, y: 2 }],
    ['computer.click', { button: '1', x: '1', y: 2 }],
    ['computer.start_program', { name: 'web', command: 'ls', keep_awake_minutes: '30' }],
    ['computer.keep_program_awake', { name: 'web', minutes: '60' }],
    ['computer.keep_program_awake', { name: 1, minutes: 60 }],
    ['computer.exec_root', { command: 1, timeout_s: 5 }],
    ['computer.exec_root', { command: 'ls', timeout_s: '5' }],
    ['computer.wake_when', { note: 'n', timeout_minutes: '60' }],
    ['computer.wake_when', { note: 'n', program: 1 }],
    ['computer.cancel_wake', { wake_id: 1 }],
    ['computer.exec', { command: 'ls', timeout_s: 5, cwd: '~/a', safe: 'true' }],
    ['routines.create', { name: 1, cron: 'c', timezone: 'UTC', prompt: 'p' }],
  ] as const)('%s rejects wrong types %j', (key, input) => {
    const [id, action] = key.split('.') as [string, string];
    expect(inputProblem(schemaOf(id, action), input)).toBeDefined();
  });

  it.each([
    ['web_fetch.fetch', { url: 'https://a.b', max_chars: 0 }],
    ['web_fetch.fetch', { url: 'https://a.b', max_chars: 9000 }],
    ['web_fetch.fetch', { url: 'https://a.b', offset: -1 }],
    ['web_search.search', { query: 'x', count: 0 }],
    ['web_search.search', { query: 'x', count: 11 }],
    ['files.read', { path: 'a', max_chars: 0 }],
    ['files.read', { path: 'a', max_chars: 24001 }],
    ['files.read', { path: 'a', offset: -1 }],
    ['files.grep', { pattern: 'x', max_results: 101 }],
    ['files.glob', { pattern: '*', max_results: 201 }],
    ['files.view', { path: 'uploads/a', version: 0, sha256: 'a'.repeat(64) }],
    ['files.view', { path: '/uploads/a', version: 1, sha256: 'a'.repeat(64) }],
    ['files.view', { path: 'uploads/a', version: 1, sha256: 'A'.repeat(64) }],
    ['files.view', { path: 'uploads/a', version: 1, sha256: 'a'.repeat(64), max_chars: 24001 }],
    ['files.write', { path: 'a', content: 'c', expected_version: -1 }],
    ['files.delete', { path: 'a', expected_version: -1 }],
    [
      'skills.propose',
      { key: 'Bad_Key', name: 'n', description: 'd', instructions: 'i', kind: 'new' },
    ],
    [
      'skills.propose',
      { key: 'a', name: 'n', description: 'd', instructions: 'i', kind: 'delete' },
    ],
    ['skills.propose', { key: 'a', name: '', description: 'd', instructions: 'i', kind: 'new' }],
    [
      'skills.propose',
      { key: 'a', name: 'n', description: 'd', instructions: 'x'.repeat(16001), kind: 'new' },
    ],
    ['computer.start_program', { name: 'Web', command: 'ls' }],
    ['computer.start_program', { name: 'a'.repeat(33), command: 'ls' }],
    ['computer.start_program', { name: 'web', command: '' }],
    ['computer.program_logs', { name: 'web', tail_lines: 0 }],
    ['computer.program_logs', { name: 'web', tail_lines: 1001 }],
    ['computer.stop_program', { name: '-web' }],
    ['computer.start_program', { name: 'web', command: 'ls', keep_awake_minutes: 9 }],
    ['computer.keep_program_awake', { name: 'web', minutes: 9 }],
    ['computer.wake_when', { note: '' }],
    ['computer.wake_when', { note: 'x'.repeat(501) }],
    ['computer.wake_when', { note: 'n', timeout_minutes: 0 }],
    ['computer.wake_when', { note: 'n', program: 'Web' }],
    ['computer.cancel_wake', { wake_id: '' }],
    ['computer.run_job', { name: 'build', command: 'ls', minutes: 121 }],
    ['computer.exec', { command: 'ls', timeout_s: 5, cwd: '~/a', net: 'other' }],
    ['routines.create', { name: '', cron: '0 9 * * *', timezone: 'UTC', prompt: 'p' }],
    ['routines.create', { name: 'x'.repeat(121), cron: 'c', timezone: 'UTC', prompt: 'p' }],
    ['routines.create', { name: 'n', cron: 'c', timezone: 'UTC', prompt: 'x'.repeat(16385) }],
    ['plan.task', { plan: PLAN_ID, op: 'start', ids: [] }],
    ['plan.verify', { plan: PLAN_ID, scope: 'plan', commit: 'a'.repeat(39), checks: [CHECK] }],
    [
      'plan.checks',
      { plan: PLAN_ID, repo_path: '~/repo', checks: [{ tier: 'fast', command: 'x' }] },
    ],
    ['memory.search', { query: 'x', sources: [] }],
    ['memory.search', { query: 'x', sources: ['other'] }],
    ['memory.search', { query: 'x', sources: ['memory', 'memory'] }],
    ['memory.search', { query: 'x'.repeat(501), sources: ['memory'] }],
    ['memory.search', { query: 'x', sources: ['memory'], limit: 21 }],
    ['ask_user.ask', { question: 'q', options: [] }],
    ['ask_user.ask', { question: '', options: [{ id: 'a', label: 'A' }] }],
  ] as const)('%s rejects out-of-range %j', (key, input) => {
    const [id, action] = key.split('.') as [string, string];
    expect(inputProblem(schemaOf(id, action), input)).toBeDefined();
  });
});
