// Tool-catalog types and the registry-down fallback used by buildContext (#335).
import { Code, ConnectError } from '@connectrpc/connect';

/** A tool reference pinned on an agent. */
export interface ToolRef {
  toolId: string;
  version: number;
  actions: string[];
}

/** One tool description returned by the tool catalog. */
export interface DescribedTool {
  modelName: string;
  toolId: string;
  version: number;
  action: string;
  toolRef: string;
  description: string;
  inputSchemaJson: string;
  destination: string;
  credentialHandle: string;
  destinationArg?: string; // input property carrying the destination; empty when unused
  risk?: string; // the action's risk class; empty when none is recorded
  devRole?: string; // 'open_pr' or 'merge_pr'; empty when the tool has no role
}

/** The tool catalog client (tool-mcp-registry DescribeTools). */
export interface ToolCatalog {
  describeTools(req: { userId: string; refs: ToolRef[] }): Promise<{ tools: DescribedTool[] }>;
}

/**
 * The part of the service logger the catalog fallback uses. `error` is optional so the warn-only
 * activity logger still fits; a rejected request is then logged at warn level.
 */
export interface CatalogLogger {
  warn(obj: object, msg: string): void;
  error?(obj: object, msg: string): void;
}

/** Log a failed catalog call: InvalidArgument is a caller bug (error), anything else an outage (warn). */
function logCatalogFailure(logger: CatalogLogger | undefined, err: unknown, count: number): void {
  const reason = err instanceof Error ? err.message : String(err);
  const msg = `buildContext: tool catalog unavailable; skipped ${String(count)} tool(s): ${reason}`;
  if (logger === undefined) {
    console.warn(msg);
  } else if (err instanceof ConnectError && err.code === Code.InvalidArgument) {
    const obj = { event: 'tool_catalog.rejected', refCount: count, error: err.rawMessage };
    (logger.error ?? logger.warn).call(logger, obj, msg);
  } else {
    logger.warn({ event: 'tool_catalog.unavailable', refCount: count }, msg);
  }
}

/**
 * Describe `refs` with the catalog, or undefined when the catalog call fails. The registry is
 * optional for chat: when it is down or unhealthy the turn runs without catalog tools, and the
 * next turn asks again (the gRPC client reconnects lazily). The failure is logged through
 * `logger` (console when none is given).
 */
export async function describeOrSkip(
  catalog: ToolCatalog,
  userId: string,
  refs: ToolRef[],
  logger?: CatalogLogger,
): Promise<DescribedTool[] | undefined> {
  try {
    return (await catalog.describeTools({ userId, refs })).tools;
  } catch (err) {
    logCatalogFailure(logger, err, refs.length);
    return undefined;
  }
}
