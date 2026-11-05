// Tool-catalog types and the registry-down fallback used by buildContext (#335).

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
}

/** The tool catalog client (tool-mcp-registry DescribeTools). */
export interface ToolCatalog {
  describeTools(req: { userId: string; refs: ToolRef[] }): Promise<{ tools: DescribedTool[] }>;
}

/**
 * Describe `refs` with the catalog, or undefined when the catalog call fails. The registry is
 * optional for chat: when it is down or unhealthy the turn runs without catalog tools, and the
 * next turn asks again (the gRPC client reconnects lazily).
 */
export async function describeOrSkip(
  catalog: ToolCatalog,
  userId: string,
  refs: ToolRef[],
): Promise<DescribedTool[] | undefined> {
  try {
    return (await catalog.describeTools({ userId, refs })).tools;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `buildContext: tool catalog unavailable; skipped ${String(refs.length)} tool(s): ${reason}`,
    );
    return undefined;
  }
}
