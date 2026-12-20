import type { ListCodeHostsResponseSchema, ToolRiskInfo } from '@magnet/guard-proto';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { ListedConnector, ListedProbe, ListedTool } from './listed-connectors.js';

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

export function devRoleFor(
  connectors: readonly ListedConnector[],
  serverUrl: string,
  mcpTool: string,
): DevRoleFields | undefined {
  const connector = connectors.find((c) => endpointMatches(c.endpoint, serverUrl));
  const tool = connector?.tools.find((t) => t.name === mcpTool);
  return connector === undefined || tool === undefined ? undefined : fieldsOf(tool, connector);
}

export interface DevRoleContext {
  connectors: readonly ListedConnector[];
}

const NO_ROLE: DevRoleFields = {
  devRole: '',
  devArgs: {},
  codeWebHost: '',
  headProbe: undefined,
  baseProbe: undefined,
  foldRepoCase: false,
};

export function devRoleFields(
  ctx: DevRoleContext | undefined,
  serverUrl: string,
  mcpTool: string,
): DevRoleFields {
  if (ctx === undefined) return NO_ROLE;
  return devRoleFor(ctx.connectors, serverUrl, mcpTool) ?? NO_ROLE;
}

export function buildCodeHosts(
  connectors: readonly ListedConnector[],
): MessageInitShape<typeof ListCodeHostsResponseSchema> {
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
