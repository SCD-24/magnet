/**
 * Put rustup's proxies first on PATH when rustup is installed.
 * rust-toolchain.toml is honoured only by rustup's cargo/rustc proxies; a
 * distro cargo earlier on PATH would silently build with an older rustc than
 * Cargo.lock requires. Child processes spawned afterwards inherit process.env.
 */
/* global process */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Prepend `$CARGO_HOME/bin` (default `~/.cargo/bin`) to PATH if it holds rustup.
 * @returns {void}
 */
export function preferRustup() {
  const binDir = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin');
  if (!existsSync(join(binDir, 'rustup'))) return;
  const rest = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir !== binDir);
  process.env.PATH = [binDir, ...rest].join(delimiter);
}
