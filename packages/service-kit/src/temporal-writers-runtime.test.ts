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

const SDK = String.raw`@temporalio\/(?:client|worker)`;
const SDK_ESCAPES: [string, RegExp][] = [
  [
    'namespace import',
    new RegExp(String.raw`\bimport\s*(?:type\s*)?\*\s*as\s+\w+\s*from\s*['"]${SDK}['"]`),
  ],
  [
    'default import',
    new RegExp(String.raw`\bimport\s+\w+\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"]${SDK}['"]`),
  ],
  ['dynamic import', new RegExp(String.raw`\bimport\s*\(\s*['"\x60]${SDK}['"\x60]`)],
  ['require', new RegExp(String.raw`\brequire\s*\(\s*['"\x60]${SDK}['"\x60]`)],
  ['qualified constructor', /\bnew\s+\w+\.(?:Client|WorkflowClient|ScheduleClient|Connection)\(/],
  ['connect call', /\.connect\(/],
];

/** Ways to reach the SDK that importedFromSdk (named imports only) does not see. */
function sdkEscapes(text: string): string[] {
  return SDK_ESCAPES.filter(([, re]) => re.test(text)).map(([label]) => label);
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
    expect(sdkEscapes(text)).toEqual([]);
  });

  it('importedFromSdk sees aliased and multi-line imports (the check itself)', () => {
    const text = "import {\n  Client as C,\n  type Connection,\n} from '@temporalio/client';";
    expect(importedFromSdk(text)).toEqual(['Client', 'Connection']);
  });

  it.each([
    ["import * as T from '@temporalio/client';", 'namespace import'],
    ["import type * as T from '@temporalio/worker';", 'namespace import'],
    ['import T from "@temporalio/client";', 'default import'],
    ["import T, { Client } from '@temporalio/client';", 'default import'],
    ["const T = await import('@temporalio/client');", 'dynamic import'],
    ['const T = await import(`@temporalio/worker`);', 'dynamic import'],
    ["const T = require('@temporalio/client');", 'require'],
    ['const c = new T.Client({});', 'qualified constructor'],
    ['const c = await Connection.connect({});', 'connect call'],
  ])('sdkEscapes flags %s (the check itself)', (text, label) => {
    expect(sdkEscapes(text)).toContain(label);
  });

  it('sdkEscapes leaves the real named error and enum imports alone (the check itself)', () => {
    const text =
      "import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';\n" +
      "import type { Foo } from './client.js';\nconst x = import.meta.url;";
    expect(sdkEscapes(text)).toEqual([]);
  });
});
