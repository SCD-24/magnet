import type { ListCodeHostsResponseSchema, ToolRiskInfo } from '@magnet/guard-proto';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { ListedConnector, ListedProbe, ListedTool } from './listed-connectors.js';

/** The ToolRiskInfo fields that carry a tool's role in shipping code. */
export type DevRoleFields = Pick<
  Omit<ToolRiskInfo, '$typeName'>,
  'devRole' | 'devArgs' | 'codeWebHost' | 'headProbe' | 'baseProbe' | 'foldRepoCase'
>;

type ProbeInit = NonNullable<DevRoleFields['headProbe']>;

function endpointMatches(a: string, b: string): boolean {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).href === new URL(b).href;
}

function probeOf(p: ListedProbe | undefined): ProbeInit | undefined {
  if (p === undefined) return undefined;
  return {
    $typeName: 'guard.v1.HeadProbe',
    mcpTool: p.tool,
    argsJson: JSON.stringify(p.args),
    shaPointer: p.shaPointer,
    refPointer: p.refPointer ?? '',
    baseRefPointer: p.baseRefPointer ?? '',
  };
}

function fieldsOf(tool: ListedTool, connector: ListedConnector): DevRoleFields | undefined {
  const { codeHost } = connector;
  if (tool.devRole === undefined || codeHost === undefined) return undefined;
  return {
    devRole: tool.devRole,
    devArgs: { ...tool.devArgs } as Record<string, string>,
    codeWebHost: codeHost.webHost,
    headProbe: probeOf(tool.headProbe),
    baseProbe: probeOf(tool.baseProbe),
    foldRepoCase: codeHost.foldCase === true,
  };
}

/**
 * The role of one MCP tool in shipping code. A tool has a role only when its server's registered URL
 * is the endpoint of a catalogue connector (listed or hand-registered) and its remote tool name is
 * a catalogue tool with a devRole; any other server never has one, whatever its tools are called.
 * @param connectors - the loaded catalogue.
 * @param serverUrl - the registered URL of the tool's MCP server.
 * @param mcpTool - the tool's name on the remote server.
 * @returns the role fields, or undefined when the tool has no role.
 */
export function devRoleFor(
  connectors: readonly ListedConnector[],
  serverUrl: string,
  mcpTool: string,
): DevRoleFields | undefined {
  const connector = connectors.find((c) => endpointMatches(c.endpoint, serverUrl));
  const tool = connector?.tools.find((t) => t.name === mcpTool);
  return connector === undefined || tool === undefined ? undefined : fieldsOf(tool, connector);
}

/** The catalogue and the NATIVE_DEVELOPMENT flag the registry answers roles from. */
export interface DevRoleContext {
  connectors: readonly ListedConnector[];
  enabled: boolean;
}

const NO_ROLE: DevRoleFields = {
  devRole: '',
  devArgs: {},
  codeWebHost: '',
  headProbe: undefined,
  baseProbe: undefined,
  foldRepoCase: false,
};

/**
 * The ToolRiskInfo role fields of an MCP tool; empty fields while the flag is off or the tool has none.
 * @param ctx - catalogue and flag; undefined means no catalogue.
 * @param serverUrl - the registered URL of the tool's MCP server.
 * @param mcpTool - the tool's name on the remote server.
 */
export function devRoleFields(
  ctx: DevRoleContext | undefined,
  serverUrl: string,
  mcpTool: string,
): DevRoleFields {
  if (ctx === undefined || !ctx.enabled) return NO_ROLE;
  return devRoleFor(ctx.connectors, serverUrl, mcpTool) ?? NO_ROLE;
}

/**
 * Build the ListCodeHosts answer: the code host of every catalogue connector.
 * @param connectors - the loaded catalogue.
 * @param enabled - the NATIVE_DEVELOPMENT flag; off answers an empty list.
 */
export function buildCodeHosts(
  connectors: readonly ListedConnector[],
  enabled: boolean,
): MessageInitShape<typeof ListCodeHostsResponseSchema> {
  if (!enabled) return { hosts: [] };
  return {
    hosts: connectors.flatMap((c) =>
      c.codeHost === undefined
        ? []
        : [
            {
              webHost: c.codeHost.webHost,
              gitHosts: c.codeHost.gitHosts,
              apiHosts: c.codeHost.apiHosts,
              foldCase: c.codeHost.foldCase === true,
            },
          ],
    ),
  };
}
