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

describe('SECRET_RULES shared-computer window rule (#45 W7)', () => {
  it('says a secret limited to you works on the shared computer only with with_secret or send', () => {
    expect(SECRET_RULES).toContain(
      'On the shared computer a secret limited to you is attached only to a command you run with exec with_secret',
    );
    expect(SECRET_RULES).toContain('or when you send with secrets__send');
  });

  it('says the window ends with the command, after 10 minutes at most', () => {
    expect(SECRET_RULES).toContain(
      'The access ends when that command ends, and after 10 minutes at most.',
    );
  });

  it('says ask-each-time secrets ask the user and fail in unattended runs', () => {
    expect(SECRET_RULES).toContain(
      '"ask me each time" asks the user for every such command or send',
    );
  });

  it('says every send is refused unattended, and an exec with_secret only unless the owner allowed that secret', () => {
    expect(SECRET_RULES).toContain('every secrets send is refused in any unattended run');
    expect(SECRET_RULES).toContain(
      'an exec with with_secret is refused under a routine unless the user turned on the Allow routines switch for that one secret, which is off by default',
    );
    expect(SECRET_RULES).not.toContain('does not work in an unattended run');
  });

  it('says an ask-each-time secret is not attached on your own computer without a window', () => {
    expect(SECRET_RULES).toContain(
      'attached to those requests automatically, except a secret the user set to "ask me each time"',
    );
    expect(SECRET_RULES).toContain('unless the user has opened a window for it');
  });

  it('says never to reset to fix it', () => {
    expect(SECRET_RULES).toContain('never reset the computer to fix it.');
  });

  it('no longer promises that every request carries the secret automatically', () => {
    expect(SECRET_RULES).not.toContain('carry it automatically');
  });
});

describe('SECRET_RULES path prefix guidance', () => {
  it('explains per-repo prefixes, agent scoping (a requested secret is yours only) and never printing values', () => {
    expect(SECRET_RULES).toContain('path_prefixes ["/repos/<owner>/<repo>"]');
    expect(SECRET_RULES).toContain('A secret you request is attached to you only');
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
