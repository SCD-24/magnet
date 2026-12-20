import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isEntry(argvPath, moduleUrl) {
  if (!argvPath) return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
