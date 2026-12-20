import { Code, ConnectError } from '@connectrpc/connect';

export interface ToolRef {
  toolId: string;
  version: number;
  actions: string[];
}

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
  destinationArg?: string;
  risk?: string;
  devRole?: string;
}

export interface ToolCatalog {
  describeTools(req: { userId: string; refs: ToolRef[] }): Promise<{ tools: DescribedTool[] }>;
}

export interface CatalogLogger {
  warn(obj: object, msg: string): void;
  error?(obj: object, msg: string): void;
}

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
