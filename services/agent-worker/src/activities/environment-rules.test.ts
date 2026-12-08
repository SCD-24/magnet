import { describe, expect, it } from 'vitest';
import {
  APPROVAL_LINE,
  EXEC_REGISTRIES_RULE,
  EXEC_RULES,
  EXEC_SAFE_RULE,
  PROGRAM_RULES,
  RUN_JOB_RULE,
  SECRET_RULES,
  computerRuleLines,
} from './environment-rules.js';

describe('EXEC_RULES file and build guidance', () => {
  it('tells the agent to create and change files with the files tool, not heredocs or exec scripts', () => {
    expect(EXEC_RULES).toContain(
      'Files anywhere are created and changed with the files tool (write, and edit with small targeted edits); a path starting with ~/ is a file in your home folder on the computer, such as a repository checkout. Never use long heredocs or python string replacement through exec for this.',
    );
  });

  it('tells the agent to reuse one CARGO_TARGET_DIR in its home folder and not to run builds under nice', () => {
    expect(EXEC_RULES).toContain(
      'For Rust builds, use one CARGO_TARGET_DIR in your home folder across all checkouts (safe runs set their own). Do not run builds or tests under nice.',
    );
  });

  it('tells the agent that exec can start in a folder named with cwd', () => {
    expect(EXEC_RULES).toContain('or in the folder you name with cwd (a ~/ path)');
  });
});

describe('computerRuleLines', () => {
  it('says the exec option rules between the program and approval rules, without run_job', () => {
    expect(computerRuleLines(() => false)).toEqual([
      PROGRAM_RULES,
      EXEC_SAFE_RULE,
      EXEC_REGISTRIES_RULE,
      APPROVAL_LINE,
    ]);
  });

  it('adds the run_job rule before the approval line only when run_job is offered', () => {
    expect(computerRuleLines((a) => a === 'run_job')).toEqual([
      PROGRAM_RULES,
      EXEC_SAFE_RULE,
      EXEC_REGISTRIES_RULE,
      RUN_JOB_RULE,
      APPROVAL_LINE,
    ]);
  });
});

describe('SECRET_RULES path prefix guidance', () => {
  it('explains per-repo prefixes, agent scoping and never printing values', () => {
    expect(SECRET_RULES).toContain('path_prefixes ["/repos/<owner>/<repo>"]');
    expect(SECRET_RULES).toContain('only_this_agent');
    expect(SECRET_RULES).toContain('Never ask for or print a value.');
  });

  it('says that secrets__send makes a request from outside the computer', () => {
    expect(SECRET_RULES).toContain(
      'secrets__send makes one request with a secret from outside your computer',
    );
  });

  it('says how to request several headers without values', () => {
    expect(SECRET_RULES).toContain('headers sends 2 to 4 headers together');
  });
});
