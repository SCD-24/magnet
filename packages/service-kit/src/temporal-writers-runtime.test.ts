import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * #946 step 3 (inventory): two agent-runtime writers do not build a Client. They write through the
 * runtime's one codec-configured Client, handed in as `deps.temporal`. If either one gets its own
 * Client (or Connection) without the data converter, every task start (routing.ts) or control
 * release (control-subscriber.ts) turns into a plaintext payload, which TEMPORAL_PAYLOAD_STRICT
 * refuses: a stuck task, or a control lock that is never released.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const RUNTIME_WRITERS = {
  'services/agent-runtime/src/routing.ts': /\bdeps\.temporal\.workflow\.start\(/,
  'services/agent-runtime/src/control-subscriber.ts':
    /\bdeps\.temporal\.workflow\.getHandle\??\.\(/,
};
/** Values of @temporalio/client that can open a connection or build a client. */
const CLIENT_MAKERS = ['Client', 'WorkflowClient', 'ScheduleClient', 'Connection'];

function importedFromSdk(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(
    /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'@temporalio\/(?:client|worker)'/g,
  )) {
    for (const part of (m[1] ?? '').split(',')) {
      const name = part
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name) names.push(name);
    }
  }
  return names;
}

describe('agent-runtime writers that use the runtime Client (#946)', () => {
  it.each(Object.entries(RUNTIME_WRITERS))('%s writes through deps.temporal', (file, call) => {
    expect(readFileSync(join(ROOT, file), 'utf8')).toMatch(call);
  });

  it.each(Object.keys(RUNTIME_WRITERS))('%s imports no Client, Connection or Worker', (file) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    expect(text).not.toMatch(/from\s*'@temporalio\/worker'/);
    expect(text).not.toMatch(/\bnew\s+(Client|WorkflowClient|ScheduleClient|Connection)\(/);
    expect(importedFromSdk(text).filter((n) => CLIENT_MAKERS.includes(n))).toEqual([]);
  });

  it('importedFromSdk sees aliased and multi-line imports (the check itself)', () => {
    const text = "import {\n  Client as C,\n  type Connection,\n} from '@temporalio/client';";
    expect(importedFromSdk(text)).toEqual(['Client', 'Connection']);
  });
});
