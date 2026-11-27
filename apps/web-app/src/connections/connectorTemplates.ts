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
  {
    id: 'notion',
    label: 'Notion',
    name: 'Notion',
    url: 'https://mcp.notion.com/mcp',
    tokenLabel: 'MCP token',
    tokenHelp:
      'A workspace owner creates an MCP token in the Notion developer portal. Only Business and Enterprise plans have them.',
    docsUrl: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
  },
  {
    id: 'atlassian',
    label: 'Atlassian (Jira, Confluence)',
    name: 'Atlassian',
    url: 'https://mcp.atlassian.com/v2/mcp',
    tokenLabel: 'Service account API key',
    tokenHelp:
      'Use a service account API key, and ask your Atlassian admin to allow API token sign-in. A personal API token does not work here.',
    docsUrl:
      'https://support.atlassian.com/atlassian-ai-gateway/docs/configure-authentication-via-api-token/',
  },
  {
    id: 'slack',
    label: 'Slack (your own Slack app)',
    name: 'Slack',
    url: 'https://mcp.slack.com/mcp',
    tokenLabel: 'User token',
    tokenHelp:
      "Slack's guide signs in with OAuth through your own Slack app. A user token from an internal app that your admin approved for MCP may also work. This is untested.",
    docsUrl: 'https://docs.slack.dev/ai/slack-mcp-server/',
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
