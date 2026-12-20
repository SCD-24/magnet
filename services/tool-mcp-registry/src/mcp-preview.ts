import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type {
  McpToolPreviewSchema,
  PreviewMcpServerRequest,
  PreviewMcpServerResponseSchema,
} from '@magnet/guard-proto';
import { invalidArgument, requireCaller, spiffeId } from '@magnet/service-kit';
import { requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import { formatFindings, lintDescription } from './lint.js';
import { canonicalJson, schemaHash } from './mcp-introspector.js';
import type { IntrospectRequest, McpIntrospector, McpToolInfo } from './mcp-introspector.js';
import type { ToolRiskLogger } from './tool-risk.js';

export const CALLERS = [spiffeId('platform-api')];

const MAX_DESCRIPTION_CHARS = 1024;
export const STRICTEST_CLASS = 'spend';

const PRIVATE_DESTINATION = 'destination_private';

type PreviewInit = MessageInitShape<typeof PreviewMcpServerResponseSchema>;
type ToolPreviewInit = MessageInitShape<typeof McpToolPreviewSchema>;

export { invalidArgument as invalid } from '@magnet/service-kit';

export function assertUrl(url: string): void {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw invalidArgument('invalid url');
  }
  if (protocol !== 'https:' && protocol !== 'http:') throw invalidArgument('url must be http(s)');
}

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

export function createPreview(introspect: McpIntrospector, logger: ToolRiskLogger) {
  return async (req: Req<PreviewMcpServerRequest>, ctx: HandlerContext): Promise<PreviewInit> => {
    requireCaller(ctx, CALLERS);
    if (req.userId === '') throw invalidArgument('user_id_required');
    requireUserId(req.userId);
    assertUrl(req.url);
    const { userId, url, credentialHandle } = req;
    const tools = await fetchTools(introspect, { userId, url, authMethod: '', credentialHandle });
    const { reviewed, hash } = review(tools);
    logger.info({ tools: reviewed.length }, 'mcp server previewed');
    return { tools: reviewed.map(previewOf), schemaHash: hash };
  };
}
