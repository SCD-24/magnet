/** A vendor's own hosted MCP server that the custom connector form can fill in. */
export interface ConnectorTemplate {
  /** Stable value of the "Start from" choice. */
  id: string;
  /** Text of the choice. */
  label: string;
  /** Connector name the form starts with; the tool prefix comes from it. */
  name: string;
  /** The vendor's MCP address, https only. */
  url: string;
  /** What the token field is called for this vendor. */
  tokenLabel: string;
  /** One sentence on which token to create; no vendor menu paths, which change. */
  tokenHelp: string;
  /** The vendor's own setup page, opened in a new tab. */
  docsUrl: string;
}

/**
 * Vendors whose hosted MCP server takes a token the user creates, so the existing custom connector
 * route fits. Addresses and token rules are from each vendor's docs, read on 26 November 2026;
 * none has been run against the real server yet.
 */
export const CONNECTOR_TEMPLATES: readonly ConnectorTemplate[] = [
  {
    id: 'linear-read',
    label: 'Linear (read only)',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp/readonly',
    tokenLabel: 'API key',
    tokenHelp:
      'Create a Linear API key with only the Read permission. This address only ever offers read tools.',
    docsUrl: 'https://linear.app/docs/mcp',
  },
  {
    id: 'linear-write',
    label: 'Linear (read and write)',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp',
    tokenLabel: 'API key',
    tokenHelp:
      'Create a Linear API key. With write access, agents can create and change issues, so check the risk of each tool on the next step.',
    docsUrl: 'https://linear.app/docs/mcp',
  },
  {
    id: 'gitlab',
    label: 'GitLab.com',
    name: 'GitLab',
    url: 'https://gitlab.com/api/v4/mcp',
    tokenLabel: 'Access token',
    tokenHelp:
      'Use a fine-grained personal access token with the Execute permission on the MCP tool. GitLab refuses legacy, project and group tokens. On your own GitLab, replace gitlab.com in the address.',
    docsUrl: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/',
  },
];

/**
 * The template with an id.
 * @param id - the "Start from" value.
 * @returns the template, or undefined for the blank form or an unknown id.
 */
export function findTemplate(id: string): ConnectorTemplate | undefined {
  return CONNECTOR_TEMPLATES.find((template) => template.id === id);
}
