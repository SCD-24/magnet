import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * #946 step 1: the inventory of everything that writes to Temporal. TEMPORAL_PAYLOAD_STRICT may only
 * become the default when every writer encrypts, so a new writer must show up here, and a Client or
 * Worker must be built with the codec data converter. A failure of the first test means: add the
 * file below after checking it uses a codec-configured Client (`temporalClientDataConverter`) or
 * Worker (`temporalWorkerDataConverter`), or gets its Client from one that does.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Write calls of the Temporal TypeScript SDK that carry a payload, by the name this inventory gives
 * them. `handle.cancel()` is left out: it carries no payload, and `.cancel()` also matches abort
 * scopes and timers.
 */
const WRITE_CALLS: Record<string, RegExp> = {
  client: /\bnew (?:Client|WorkflowClient|ScheduleClient)\(/,
  worker: /\bWorker\.create\(/,
  start: /\.workflow\.start\(/,
  execute: /\.workflow\.execute\(/,
  signalWithStart: /\.signalWithStart\(/,
  signal: /\.signal\(/,
  update: /\.(?:executeUpdate|startUpdate)\(/,
  terminate: /\.getHandle\([^)]*\)\s*\.terminate\(/,
  schedule: /\.schedule\.(?:create|getHandle)\(/,
};

/**
 * A line that imports (or re-exports, or dynamically imports) the Temporal client, worker or testing
 * SDK (`@temporalio/testing` starts a whole server with its own Client). The
 * call patterns above are a regex over names, so an aliased Client, a destructured `workflow`, or a
 * new write method would slip past them. A file that is not listed in SDK_IMPORTERS fails the
 * import test instead, whatever it calls.
 */
const SDK_IMPORT =
  /(?:from|import\s*\(|require\s*\()\s*['"]@temporalio\/(?:client|worker|testing)['"]/;

/**
 * Every production file in services/*\/src and packages/*\/src that imports the Temporal client or
 * worker SDK. Writers are in TS_WRITERS; the rest only use error classes, enums or option types.
 * Adding a file here means: check how it gets its Client or Worker, then also list it in TS_WRITERS
 * if it writes.
 */
const SDK_IMPORTERS: Record<string, string> = {
  'services/agent-runtime/src/question-answered-subscriber.ts': 'error class',
  'services/agent-runtime/src/routing.ts': 'error class and enum',
  'services/agent-runtime/src/runtime.ts': 'builds the Client and the Worker',
  'services/agent-runtime/src/task-reconcile.ts':
    'error class; reads workflow status with describe, never writes',
  'services/agent-runtime/src/thread-compact-subscriber.ts': 'error class',
  'services/agent-runtime/src/workflow-bundle.ts': 'option type',
  'services/agent-runtime/src/workflow-cancel.ts': 'error class',
  'services/agent-worker/src/main.ts': 'builds the Worker',
  'services/task-scheduler/src/fire.ts': 'error class and enum',
  'services/task-scheduler/src/main.ts': 'builds the Client',
};

/** Every production TypeScript file that writes to Temporal, and what it calls. */
const TS_WRITERS: Record<string, string[]> = {
  // Builds the runtime's one Client and its Worker; also signal-with-start of the digest workflow.
  'services/agent-runtime/src/runtime.ts': ['client', 'worker', 'signalWithStart'],
  // These use the runtime's Client, passed in as `temporal`.
  'services/agent-runtime/src/routing.ts': ['start'],
  'services/agent-runtime/src/control-subscriber.ts': ['signal'],
  'services/agent-runtime/src/workflow-cancel.ts': ['signal'],
  'services/agent-runtime/src/question-answered-subscriber.ts': ['signal'],
  'services/agent-runtime/src/thread-compact-subscriber.ts': ['start'],
  // Workflow code: signals a child from the runtime Worker, whose data converter encodes it.
  'services/agent-runtime/src/workflows/delegation-parent-cancel.ts': ['signal'],
  'services/agent-worker/src/main.ts': ['worker'],
  'services/task-scheduler/src/main.ts': ['client'],
  'services/task-scheduler/src/fire.ts': ['start'],
};

/** Files that build a Client or Worker, and the data converter each one must pass. */
const CONVERTED: Record<string, RegExp[]> = {
  'services/agent-runtime/src/runtime.ts': [
    /dataConverterOption\(\s*temporalWorkerDataConverter\(/,
    /dataConverterOption\(\s*temporalClientDataConverter\(/,
  ],
  'services/agent-worker/src/main.ts': [/dataConverterOption\(\s*temporalWorkerDataConverter\(/],
  'services/task-scheduler/src/main.ts': [/dataConverterOption\(\s*temporalClientDataConverter\(/],
};

/** Rust files that call the Temporal gRPC API's write methods. */
const RUST_WRITE =
  /\b(signal_workflow_execution|start_workflow_execution|signal_with_start_workflow_execution|terminate_workflow_execution)\b/;
const RUST_WRITERS = ['services/policy-guard/src/clients/temporal.rs'];

/** Test files, test harnesses and fixtures: not production writers. */
const NOT_PRODUCTION =
  /(\.test\.[cm]?[jt]sx?|-harness\.[cm]?[jt]sx?|\.d\.[cm]?ts)$|[\\/](__fixtures__|node_modules|dist|tests)[\\/]/;

/** Every extension a JavaScript or TypeScript source file can have: a writer is not only `.ts`. */
const JS_TS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function sourceFiles(dir: string, extension: string | string[]): string[] {
  const extensions = [extension].flat();
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name === 'dist'
        ? []
        : sourceFiles(path, extension);
    }
    return extensions.some((e) => path.endsWith(e)) && !NOT_PRODUCTION.test(path) ? [path] : [];
  });
}

/** The `src` folder of every workspace in `top` (services or packages). */
function workspaceSources(top: string, extension: string | string[]): string[] {
  const base = join(ROOT, top);
  return readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .flatMap((e) => {
      try {
        return sourceFiles(join(base, e.name, 'src'), extension);
      } catch {
        return [];
      }
    });
}

/** services/*\/src and packages/*\/src: a Temporal writer may sit in a shared package too. */
function serviceSources(extension: string | string[]): string[] {
  return [...workspaceSources('services', extension), ...workspaceSources('packages', extension)];
}

const rel = (path: string): string => relative(ROOT, path).split('\\').join('/');

describe('Temporal writers (#946 step 1)', () => {
  it('lists every production TypeScript file that writes to Temporal, and how', () => {
    const found: Record<string, string[]> = {};
    for (const path of serviceSources(JS_TS)) {
      const text = readFileSync(path, 'utf8');
      const kinds = Object.entries(WRITE_CALLS)
        .filter(([, pattern]) => pattern.test(text))
        .map(([kind]) => kind)
        .sort();
      if (kinds.length > 0) found[rel(path)] = kinds;
    }
    const expected = Object.fromEntries(
      Object.entries(TS_WRITERS).map(([file, kinds]) => [file, [...kinds].sort()]),
    );
    expect(found).toEqual(expected);
  });

  it('imports the Temporal client or worker SDK only in the files listed, in services and packages', () => {
    const importers = serviceSources(JS_TS)
      .filter((path) => SDK_IMPORT.test(readFileSync(path, 'utf8')))
      .map(rel)
      .sort();
    expect(importers).toEqual(Object.keys(SDK_IMPORTERS).sort());
    // Every writer in TS_WRITERS either imports the SDK (and is listed above) or gets its Client from
    // one that does; a file that makes a Client or Worker must import it.
    for (const [file, kinds] of Object.entries(TS_WRITERS)) {
      if (kinds.includes('client') || kinds.includes('worker')) {
        expect(SDK_IMPORTERS, file).toHaveProperty([file]);
      }
    }
  });

  it('builds every Client and Worker with the payload codec data converter', () => {
    const builders = Object.entries(TS_WRITERS)
      .filter(([, kinds]) => kinds.includes('client') || kinds.includes('worker'))
      .map(([file]) => file)
      .sort();
    expect(builders).toEqual(Object.keys(CONVERTED).sort());
    for (const [file, patterns] of Object.entries(CONVERTED)) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      for (const pattern of patterns) expect(text, `${file} ${String(pattern)}`).toMatch(pattern);
    }
  });

  it('constructs a Client nowhere else, so the other writers take the converted one', () => {
    const makers = serviceSources(JS_TS)
      .filter((path) => WRITE_CALLS['client']?.test(readFileSync(path, 'utf8')))
      .map(rel)
      .sort();
    expect(makers).toEqual([
      'services/agent-runtime/src/runtime.ts',
      'services/task-scheduler/src/main.ts',
    ]);
  });

  it('has one Rust writer, policy-guard, and it encrypts with its payload key', () => {
    const found = serviceSources('.rs')
      .filter((path) => RUST_WRITE.test(readFileSync(path, 'utf8')))
      .map(rel)
      .sort();
    expect(found).toEqual(RUST_WRITERS);
    const text = readFileSync(join(ROOT, 'services/policy-guard/src/clients/temporal.rs'), 'utf8');
    expect(text).toMatch(/payload_key:\s*Option<&PayloadKey>/);
    expect(text).toMatch(/key\s*\.encrypt_for_workflow\(&payload,\s*namespace,\s*&workflow_id\)/);
  });
});
