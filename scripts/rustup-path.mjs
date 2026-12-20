/* global process */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export function preferRustup() {
  const binDir = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin');
  if (!existsSync(join(binDir, 'rustup'))) return;
  const rest = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir !== binDir);
  process.env.PATH = [binDir, ...rest].join(delimiter);
}
