import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Zod3Url } from '@magnet/api-contract';
import { z } from 'zod';
import { lintDescription } from './lint.js';

/** Maximum length of a pinned tool description, in characters. */
export const MAX_PINNED_DESCRIPTION_LENGTH = 1024;

/** Directory holding the connector data shipped with the release. */
export const RELEASE_CONNECTORS_DIR = fileURLToPath(new URL('../connectors', import.meta.url));

const JSON_SUFFIX = '.json';

const MAX_DEV_ARGS = 6;
const MAX_GIT_HOSTS = 4;
const MAX_API_HOSTS = 4;
const DEV_ARG_KEYS = ['owner', 'repo', 'head', 'base', 'number', 'head_sha'] as const;
const HEAD_PROBE_VARS = ['$owner', '$repo', '$head', '$number'] as const;
const BASE_PROBE_VARS = [...HEAD_PROBE_VARS, '$base'] as const;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const POINTER_RE = /^(\/[^/]*)*$/;

const hostSchema = z.string().regex(HOST_RE);

/** Host names of a connector's code host: lower case, no scheme, no path. */
const codeHostSchema = z.object({
  webHost: hostSchema,
  gitHosts: z.array(hostSchema).min(1).max(MAX_GIT_HOSTS),
  apiHosts: z.array(hostSchema).max(MAX_API_HOSTS),
  foldCase: z.boolean().optional(),
});

/** A read tool call and the JSON pointers into its answer; `vars` are the `$` names args may use. */
function probeSchema(vars: readonly string[]) {
  const arg = z
    .union([z.string(), z.number(), z.boolean(), z.null()])
    .refine((v) => typeof v !== 'string' || !v.startsWith('$') || vars.includes(v), {
      error: 'unknown $ variable',
    });
  return z.object({
    tool: z.string().regex(/^[a-z][a-z0-9_]*$/),
    args: z.record(z.string(), arg),
    shaPointer: z.string().regex(POINTER_RE).min(1),
    refPointer: z.string().regex(POINTER_RE).min(1).optional(),
    baseRefPointer: z.string().regex(POINTER_RE).min(1).optional(),
  });
}

const pinnedToolSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  toolset: z.string().min(1),
  riskClass: z.enum(['read', 'write-reversible', 'write-irreversible', 'spend']),
  description: z.string().min(1).max(MAX_PINNED_DESCRIPTION_LENGTH),
  devRole: z.enum(['open_pr', 'merge_pr']).optional(),
  devArgs: z
    .partialRecord(z.enum(DEV_ARG_KEYS), z.string().min(1))
    .refine((m) => Object.keys(m).length <= MAX_DEV_ARGS, { error: 'too many devArgs' })
    .optional(),
  headProbe: probeSchema(HEAD_PROBE_VARS).optional(),
  baseProbe: probeSchema(BASE_PROBE_VARS).optional(),
});

const authSchema = z.object({
  type: z.literal('oauth2'),
  authorizationUrl: Zod3Url,
  tokenUrl: Zod3Url,
  refresh: z.boolean(),
  readScopes: z.array(z.string().min(1)).min(1),
  writeScopes: z.array(z.string().min(1)),
});

/** Schema for one listed-connector data file. */
export const listedConnectorSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    name: z.string().min(1),
    toolPrefix: z.string().regex(/^[a-z][a-z0-9-]*$/),
    endpoint: Zod3Url,
    auth: authSchema,
    codeHost: codeHostSchema.optional(),
    tools: z.array(pinnedToolSchema).min(1),
  })
  .superRefine((c, ctx) => {
    const names = c.tools.map((t) => t.name);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: 'custom', message: 'duplicate tool names' });
    }
    c.tools.forEach((t, i) => {
      const found = lintDescription(t.description);
      if (found.length > 0) {
        const message = found.map((f) => f.type).join(', ');
        ctx.addIssue({ code: 'custom', path: ['tools', i, 'description'], message });
      }
    });
    devRoleIssues(c, ctx);
  });

/** A validated listed connector. */
export type ListedConnector = z.output<typeof listedConnectorSchema>;

/** A validated catalogue tool. */
export type ListedTool = ListedConnector['tools'][number];

/** The code host of a validated listed connector. */
export type ListedCodeHost = z.output<typeof codeHostSchema>;

/** A validated probe: a read tool call plus pointers into its answer. */
export type ListedProbe = NonNullable<ListedTool['headProbe']>;

const REQUIRED_DEV_ARGS: Record<'open_pr' | 'merge_pr', readonly string[]> = {
  open_pr: ['owner', 'repo', 'head', 'base'],
  merge_pr: ['owner', 'repo', 'number'],
};

type Shape = { tools: ListedTool[]; codeHost?: ListedCodeHost | undefined };

function isReadTool(c: Shape, name: string): boolean {
  return c.tools.some((t) => t.name === name && t.riskClass === 'read');
}

function devToolIssues(c: Shape, t: ListedTool, role: 'open_pr' | 'merge_pr'): string[] {
  const issues: string[] = [];
  if (c.codeHost === undefined) issues.push('devRole needs codeHost');
  const given = t.devArgs ?? {};
  const missing = REQUIRED_DEV_ARGS[role].filter((k) => !Object.hasOwn(given, k));
  if (missing.length > 0) issues.push(`devArgs lacks ${missing.join(', ')}`);
  if (t.headProbe === undefined || !isReadTool(c, t.headProbe.tool)) {
    issues.push('devRole needs a headProbe on a read tool of this connector');
  }
  if (t.baseProbe !== undefined && !isReadTool(c, t.baseProbe.tool)) {
    issues.push('baseProbe must use a read tool of this connector');
  }
  return issues;
}

/** Add an issue for every tool whose devRole lacks what the Policy Guard needs to use it. */
function devRoleIssues(c: Shape, ctx: z.core.$RefinementCtx): void {
  c.tools.forEach((t, i) => {
    if (t.devRole === undefined) return;
    for (const message of devToolIssues(c, t, t.devRole)) {
      ctx.addIssue({ code: 'custom', path: ['tools', i, 'devRole'], message });
    }
  });
}

/** A data file that was refused, with the reason. */
export interface RejectedConnectorFile {
  file: string;
  reason: string;
}

/** Result of loading listed connectors. */
export interface ListedConnectorsResult {
  connectors: ListedConnector[];
  rejected: RejectedConnectorFile[];
}

type FileOutcome = { connector: ListedConnector } | { rejected: RejectedConnectorFile };

async function loadFile(file: string): Promise<FileOutcome> {
  try {
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
    const parsed = listedConnectorSchema.safeParse(raw);
    if (parsed.success) return { connector: parsed.data };
    const reason = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return { rejected: { file, reason } };
  } catch (err) {
    return { rejected: { file, reason: err instanceof Error ? err.message : String(err) } };
  }
}

async function loadDir(dir: string): Promise<FileOutcome[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(JSON_SUFFIX)).sort();
  return Promise.all(names.map((n) => loadFile(join(dir, n))));
}

async function loadOptionalDir(dir: string): Promise<FileOutcome[]> {
  try {
    return await loadDir(dir);
  } catch (err) {
    return [{ rejected: { file: dir, reason: err instanceof Error ? err.message : String(err) } }];
  }
}

/**
 * Load the listed connectors shipped with the release plus any operator entries.
 * A bad operator file is reported in `rejected` and never removes release entries;
 * an operator entry whose id matches an earlier one is rejected.
 * @param operatorDir - LISTED_CONNECTORS_DIR, when configured.
 * @param releaseDir - release data directory (overridable for tests).
 */
export async function loadListedConnectors(
  operatorDir?: string,
  releaseDir: string = RELEASE_CONNECTORS_DIR,
): Promise<ListedConnectorsResult> {
  const outcomes = [
    ...(await loadDir(releaseDir)),
    ...(operatorDir === undefined ? [] : await loadOptionalDir(operatorDir)),
  ];
  const result: ListedConnectorsResult = { connectors: [], rejected: [] };
  const seen = new Set<string>();
  for (const o of outcomes) {
    if ('rejected' in o) result.rejected.push(o.rejected);
    else if (seen.has(o.connector.id)) {
      result.rejected.push({ file: o.connector.id, reason: 'duplicate connector id' });
    } else {
      seen.add(o.connector.id);
      result.connectors.push(o.connector);
    }
  }
  return result;
}
