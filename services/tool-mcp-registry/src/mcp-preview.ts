import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type {
  McpToolPreviewSchema,
  PreviewMcpServerRequest,
  PreviewMcpServerResponseSchema,
} from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import { requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import { formatFindings, lintDescription } from './lint.js';
import { canonicalJson, schemaHash } from './mcp-introspector.js';
import type { IntrospectRequest, McpIntrospector, McpToolInfo } from './mcp-introspector.js';
import type { ToolRiskLogger } from './tool-risk.js';

export const CALLERS = [spiffeId('platform-api')];

/** Longest description, in characters, a preview shows and a register pins. */
const MAX_DESCRIPTION_CHARS = 1024;
/** Class proposed for every MCP tool and given to every action the request leaves unclassified. */
export const STRICTEST_CLASS = 'spend';

/** Egress refusal reason of a private destination, as it surfaces in an introspection error. */
const PRIVATE_DESTINATION = 'destination_private';

type PreviewInit = MessageInitShape<typeof PreviewMcpServerResponseSchema>;
type ToolPreviewInit = MessageInitShape<typeof McpToolPreviewSchema>;

/** ConnectError InvalidArgument carrying the given message. */
export function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

/** @throws ConnectError InvalidArgument when url is not an http(s) URL. */
export function assertUrl(url: string): void {
  let protocol = '';
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw invalid('invalid url');
  }
  if (protocol !== 'https:' && protocol !== 'http:') throw invalid('url must be http(s)');
}

/** Introspect; an egress refusal of a private destination becomes FailedPrecondition 'mcp_server_private'. */
export async function fetchTools(
  introspect: McpIntrospector,
  req: IntrospectRequest,
): Promise<McpToolInfo[]> {
  try {
    return await introspect(req);
  } catch (e) {
    if (ConnectError.from(e).rawMessage.includes(PRIVATE_DESTINATION)) {
      throw new ConnectError('mcp_server_private', Code.FailedPrecondition);
    }
    throw e;
  }
}

interface Reviewed {
  tool: McpToolInfo;
  findings: string[];
}

/**
 * Cut every description to MAX_DESCRIPTION_CHARS and lint it. `pinnable` holds the tools that
 * pass lint, without annotations: exactly what Register pins, and what `hash` covers.
 */
export function review(tools: readonly McpToolInfo[]) {
  const reviewed: Reviewed[] = tools.map((t) => {
    const tool = {
      ...t,
      description: Array.from(t.description).slice(0, MAX_DESCRIPTION_CHARS).join(''),
    };
    return { tool, findings: formatFindings(lintDescription(tool.description)) };
  });
  const pinnable: McpToolInfo[] = reviewed
    .filter((r) => r.findings.length === 0)
    .map(({ tool: { name, description, inputSchema } }) => ({ name, description, inputSchema }));
  return { reviewed, pinnable, hash: schemaHash(pinnable) };
}

function previewOf({ tool, findings }: Reviewed): ToolPreviewInit {
  return {
    name: tool.name,
    description: tool.description,
    inputSchemaJson: canonicalJson(tool.inputSchema),
    lintFindings: findings,
    annotationsJson: tool.annotations === undefined ? '' : canonicalJson(tool.annotations),
    proposedClass: STRICTEST_CLASS,
  };
}

/** Preview an MCP server: introspect, lint and hash its tools; writes nothing. */
export function createPreview(introspect: McpIntrospector, logger: ToolRiskLogger) {
  return async (req: Req<PreviewMcpServerRequest>, ctx: HandlerContext): Promise<PreviewInit> => {
    requireCaller(ctx, CALLERS);
    if (req.userId === '') throw invalid('user_id_required');
    requireUserId(req.userId);
    assertUrl(req.url);
    const { userId, url, credentialHandle } = req;
    const tools = await fetchTools(introspect, { userId, url, authMethod: '', credentialHandle });
    const { reviewed, hash } = review(tools);
    logger.info({ tools: reviewed.length }, 'mcp server previewed');
    return { tools: reviewed.map(previewOf), schemaHash: hash };
  };
}
