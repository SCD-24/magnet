import { describe, expect, it } from 'vitest';
import { EXEC_RULES, SECRET_RULES } from './environment-rules.js';

describe('EXEC_RULES file and build guidance', () => {
  it('tells the agent to create and change files with the files tool, not heredocs or exec scripts', () => {
    expect(EXEC_RULES).toContain(
      'Files anywhere are created and changed with the files tool (write, and edit with small targeted edits); a path starting with ~/ is a file in your home folder on the computer, such as a repository checkout. Never use long heredocs or python string replacement through exec for this.',
    );
  });

  it('tells the agent to reuse one CARGO_TARGET_DIR in its home folder and not to run builds under nice', () => {
    expect(EXEC_RULES).toContain(
      'For Rust builds, use one CARGO_TARGET_DIR in your home folder across all checkouts. Do not run builds or tests under nice.',
    );
  });
});

describe('SECRET_RULES path prefix guidance', () => {
  it('explains per-repo prefixes, agent scoping and never printing values', () => {
    expect(SECRET_RULES).toContain('path_prefixes ["/repos/<owner>/<repo>"]');
    expect(SECRET_RULES).toContain('only_this_agent');
    expect(SECRET_RULES).toContain('Never ask for or print a value.');
  });
});
