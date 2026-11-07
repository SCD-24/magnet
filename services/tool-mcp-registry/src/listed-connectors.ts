import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { lintDescription } from './lint.js';

/** Maximum length of a pinned tool description, in characters. */
export const MAX_PINNED_DESCRIPTION_LENGTH = 1024;

/** Directory holding the connector data shipped with the release. */
export const RELEASE_CONNECTORS_DIR = fileURLToPath(new URL('../connectors', import.meta.url));

const JSON_SUFFIX = '.json';

const pinnedToolSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  toolset: z.string().min(1),
  riskClass: z.enum(['read', 'write-reversible', 'write-irreversible', 'spend']),
  description: z.string().min(1).max(MAX_PINNED_DESCRIPTION_LENGTH),
});

const authSchema = z.object({
  type: z.literal('oauth2'),
  authorizationUrl: z.string().url(),
  tokenUrl: z.string().url(),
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
    endpoint: z.string().url(),
    auth: authSchema,
    tools: z.array(pinnedToolSchema).min(1),
  })
  .superRefine((c, ctx) => {
    const names = c.tools.map((t) => t.name);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate tool names' });
    }
    c.tools.forEach((t, i) => {
      const found = lintDescription(t.description);
      if (found.length > 0) {
        const message = found.map((f) => f.type).join(', ');
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tools', i, 'description'], message });
      }
    });
  });

/** A validated listed connector. */
export type ListedConnector = z.output<typeof listedConnectorSchema>;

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
