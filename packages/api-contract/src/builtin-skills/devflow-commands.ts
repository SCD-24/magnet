/**
 * Every devflow command, in order: a pinned copy of `COMMANDS` in crates/devflow/src/cli.rs.
 * A skill text writes one as `devflow <command>`.
 */
export const DEVFLOW_COMMANDS = [
  'doctor',
  'map',
  'find',
  'tests-for',
  'impact',
  'outline',
  'symbol',
  'git',
  'worktrees',
  'secrets',
  'standards',
  'ci-lint',
  'test-dups',
  'script',
  'changes',
] as const;
