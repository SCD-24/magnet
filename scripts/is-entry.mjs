/** Entry-script detection shared by the root scripts. */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether the module at `moduleUrl` is the process entry script. Compares real paths: Node
 * resolves symlinks in `import.meta.url` but not in `process.argv[1]`, so a symlinked checkout
 * would otherwise skip the run and exit 0.
 * @param {string | undefined} argvPath - process.argv[1].
 * @param {string} moduleUrl - the module's import.meta.url.
 * @returns {boolean} true when both name the same file.
 */
export function isEntry(argvPath, moduleUrl) {
  if (!argvPath) return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
