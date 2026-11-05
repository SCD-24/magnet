import type { OutboundTool } from '../gateApi';

const ANY_SITE = 'Can reach any site';

function ToolRow({ tool }: { tool: OutboundTool }) {
  return (
    <li className="gate-tool">
      <span className="gate-host">{tool.name}</span>
      {tool.connector && <span className="gate-tag">Connector</span>}
      <span className="settings-help">{tool.anySite ? ANY_SITE : tool.hosts.join(', ')}</span>
    </li>
  );
}

/**
 * The tools of one agent that can reach outside Magnet, from the tool catalogue.
 * @param props - the tools and the list's name.
 * @returns the list.
 */
export function OutboundToolList({ tools, label }: { tools: OutboundTool[]; label: string }) {
  return (
    <ul className="gate-list" aria-label={label}>
      {tools.map((tool) => (
        <ToolRow key={tool.toolId} tool={tool} />
      ))}
    </ul>
  );
}
