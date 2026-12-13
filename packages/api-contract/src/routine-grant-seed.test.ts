import {
  ROUTINE_GRANT_ACTIONS,
  ROUTINE_GRANT_NEVER,
  ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES,
  routineGrantLimitsSchema,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_TOOL_SEEDS } from './index.js';

/**
 * The per-routine grant (#860 F3) must name every computer action that runs a command, or list it
 * as never grantable. This keeps the grant in step with the tool seed: a new shell-running action
 * fails here until someone decides which it is.
 */

/**
 * Every computer action that runs no command, listed by name. A new action is not on this list,
 * so it fails the test until it is added here (it runs no command) or to the grant or never list.
 */
const NON_COMMAND_ACTIONS = [
  'move',
  'click',
  'type',
  'key',
  'scroll',
  'wait_for',
  'set_value',
  'ui_tree',
  'screenshot',
  'install_packages',
  'list_programs',
  'program_logs',
  'stop_program',
  'keep_program_awake',
  'wake_when',
  'list_wakes',
  'cancel_wake',
  'read_page',
] as const;

/** Property names that suggest an action runs text as a program, whatever the action is called. */
const COMMAND_LIKE = /^(command|cmd|script|argv|args|shell|code|run|entrypoint)$/i;

type Action = { input_schema: { properties: Record<string, unknown> } };
const computer = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
const actions = (computer?.schema['actions'] ?? {}) as Record<string, Action>;
const names = Object.keys(actions);
const commandLike = (name: string): string[] =>
  Object.keys(actions[name]?.input_schema.properties ?? {}).filter((k) => COMMAND_LIKE.test(k));

describe('computer actions against the routine grant (#860 F3)', () => {
  const grantable: readonly string[] = ROUTINE_GRANT_ACTIONS;
  const never: readonly string[] = ROUTINE_GRANT_NEVER;
  const nonCommand: readonly string[] = NON_COMMAND_ACTIONS;

  it('finds the computer actions in the seed', () => {
    expect(computer).toBeDefined();
    expect(names.length).toBeGreaterThan(20);
  });

  it('puts every action that takes a command-like argument in the grant or the never list', () => {
    for (const name of names.filter((n) => commandLike(n).length > 0)) {
      expect(
        [...grantable, ...never],
        `computer:${name} takes ${commandLike(name).join(', ')}: grant it or list it as never`,
      ).toContain(name);
    }
  });

  it('lists every action once: grantable, never-grantable or known to run no command', () => {
    for (const name of names) {
      const homes = [grantable, never, nonCommand].filter((l) => l.includes(name)).length;
      expect(homes, `computer:${name} must be in exactly one list; new action? decide which`).toBe(
        1,
      );
    }
  });

  it('has no stale entry: every listed action exists in the seed', () => {
    for (const name of [...grantable, ...never, ...nonCommand]) {
      expect(names, `${name} is listed but is not a computer action`).toContain(name);
    }
  });

  it('keeps a no-command action free of command-like arguments', () => {
    for (const name of nonCommand) {
      expect(commandLike(name), `computer:${name} is listed as running no command`).toEqual([]);
    }
  });

  it('finds the four shell actions, three grantable and root never', () => {
    expect(names.filter((n) => commandLike(n).length > 0).sort()).toEqual([
      'exec',
      'exec_root',
      'run_job',
      'start_program',
    ]);
    expect([...grantable].sort()).toEqual(['exec', 'run_job', 'start_program']);
    expect([...never]).toEqual(['exec_root']);
  });

  it('pins the argument names of the three grantable actions', () => {
    // A new input on one of these actions could change what a command may do (where, with what
    // network, for how long). The grant checks only the inputs it knows, so adding one must fail
    // here until the grant contract has decided how to cover it, then the list is updated.
    const argNames = (name: string) =>
      Object.keys(actions[name]?.input_schema.properties ?? {}).sort();
    // `with_secret` (#45) is deliberately outside the grant: `known_keys` in policy-guard
    // `eval/routine_grant.rs` refuses an exec that names an argument it does not list, so a routine
    // run can never use a grant to attach a secret to a command.
    expect(argNames('exec')).toEqual(['command', 'cwd', 'net', 'safe', 'timeout_s', 'with_secret']);
    expect(argNames('run_job')).toEqual(['command', 'cwd', 'minutes', 'name', 'net']);
    expect(argNames('start_program')).toEqual([
      'command',
      'desktop',
      'display',
      'keep_awake_minutes',
      'name',
    ]);
  });

  it('keeps the grant caps in step with the run_job seed', () => {
    const minutes = actions['run_job']?.input_schema.properties['minutes'] as {
      maximum: number;
      description: string;
    };
    const limits = { wall_clock_s: 1, cpu_s: 1, memory_mib: 1, processes: 1 };
    const wall = (s: number) => routineGrantLimitsSchema.safeParse({ ...limits, wall_clock_s: s });
    expect(wall(minutes.maximum * 60).success).toBe(true);
    expect(wall(minutes.maximum * 60 + 1).success).toBe(false);
    expect(minutes.description).toContain(`default ${ROUTINE_GRANT_RUN_JOB_DEFAULT_MINUTES}`);
  });
});
