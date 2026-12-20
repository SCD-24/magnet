import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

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

const SDK_IMPORT =
  /(?:from|import\s*\(|require\s*\()\s*['"]@temporalio\/(?:client|worker|testing)['"]/;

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

const TS_WRITERS: Record<string, string[]> = {
  'services/agent-runtime/src/runtime.ts': ['client', 'worker', 'signalWithStart'],
  'services/agent-runtime/src/routing.ts': ['start'],
  'services/agent-runtime/src/control-subscriber.ts': ['signal'],
  'services/agent-runtime/src/workflow-cancel.ts': ['signal'],
  'services/agent-runtime/src/question-answered-subscriber.ts': ['signal'],
  'services/agent-runtime/src/thread-compact-subscriber.ts': ['start'],
  'services/agent-runtime/src/workflows/delegation-parent-cancel.ts': ['signal'],
  'services/agent-worker/src/main.ts': ['worker'],
  'services/task-scheduler/src/main.ts': ['client'],
  'services/task-scheduler/src/fire.ts': ['start'],
};

const CONVERTED: Record<string, RegExp[]> = {
  'services/agent-runtime/src/runtime.ts': [
    /dataConverterOption\(\s*temporalWorkerDataConverter\(/,
    /dataConverterOption\(\s*temporalClientDataConverter\(/,
  ],
  'services/agent-worker/src/main.ts': [/dataConverterOption\(\s*temporalWorkerDataConverter\(/],
  'services/task-scheduler/src/main.ts': [/dataConverterOption\(\s*temporalClientDataConverter\(/],
};

const RUST_WRITE =
  /\b(signal_workflow_execution|start_workflow_execution|signal_with_start_workflow_execution|terminate_workflow_execution)\b/;
const RUST_WRITERS = ['services/policy-guard/src/clients/temporal.rs'];

const NOT_PRODUCTION =
  /(\.test\.[cm]?[jt]sx?|-harness\.[cm]?[jt]sx?|\.d\.[cm]?ts)$|[\\/](__fixtures__|node_modules|dist|tests)[\\/]/;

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
