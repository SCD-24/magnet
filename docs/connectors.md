# Connect a vendor's MCP server with a token

For people who use Magnet and want an agent to work in Linear, GitLab, Notion, Atlassian or Slack, and who can create a token in that product. It covers the **Add a custom connector** dialog on the Connections page.

**Status of this page.** It was written from the web app code at `main` and from each vendor's own docs, read on 26 November 2026. **No vendor server was called with Magnet's client**, so every recipe below is untested. Where the vendor's rules make a recipe a guess, the recipe says so.

## What you get

A custom connector registers one remote MCP server under your account. Its tools then show up for your agents as `<prefix>_<tool name>`, where the prefix comes from the connector name. Nothing is connected until you paste your own token, and no agent can use the connector until you grant it.

Your token is stored in Vault, and Magnet sends it only to the host in the server address, as `Authorization: Bearer <token>`. The vendor sees whatever the agent sends and keeps its own copy of what it is given. Magnet does not control that.

## Add a connector

1. Open the account menu, then **Connections**.
2. Choose **Add connector** at the top of the page. (On an empty list you can also choose **Add your first connector** or, on the **Custom connectors** tab, **Add a custom connector**.)
3. In **Start from**, choose the vendor, or **Any server** for another one. A vendor fills in the address and name. Both stay editable.
4. Paste the token in the field under the address. Its label and a one-sentence hint depend on the vendor. For a vendor the token is required; for **Any server** it is optional.
5. Choose **Preview tools**. Magnet connects once and reads the tool list.
6. Under **Review the tools**, read what each tool says it does, and set its risk class. Every tool starts on the strictest class (**Costs money**). Lower it only for tools you have read. The classes, from least to most strict:
   - **Only reads**
   - **Changes things that can be undone**
   - **Changes that cannot be undone**
   - **Costs money**
7. Choose **Register**.

Rules the form enforces:

- The address must start with `https://`.
- The name is 1 to 128 characters. The tool prefix is made from it: lowercase letters, digits and `_`, starting with a letter, at most 24 characters. `Linear` gives `linear`.
- The token is 1 to 4096 printable characters with no spaces. The field is emptied as soon as you choose **Preview tools**, so you cannot see it again. Choosing **Back**, or closing the dialog, deletes the pending connection and the stored token, and you paste it again.
- A tool that fails Magnet's lint check is listed but left out until the server fixes it.
- Changing **Start from** clears a token you typed, so a Linear token is never sent to GitLab.

## Let an agent use it

Registering grants nothing. Open the agent, go to **Connections for @handle**, and find the connector. It starts as **No access**. Choose **Allow … read only** to grant the tools you classed as **Only reads**. The switch **Allow … to change data** also grants the tools you classed as changes.

## When the server changes its tools

A tool whose description or input schema changes stays paused. The connection row shows **Needs review: N changed, M paused**. Choose **Review changes**, check each tool and approve. Until then the agent cannot call the paused tool.

## Remove a connector

On the **Connected** tab choose **Remove** on its row. Agents lose its tools and the stored token is deleted. Revoke the token in the vendor's product too: Magnet cannot do that for you.

## Recipes

Choose the entry in **Start from**. The address and the token type are what the dialog fills in. The setup guide is the vendor's own page, so follow it for the current menu names.

| Start from                   | Address                               | Token field             | What to create                                                                                                                                                             | Vendor guide                                                                                                                   |
| ---------------------------- | ------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Linear (read only)           | `https://mcp.linear.app/mcp/readonly` | API key                 | A Linear API key with only the Read permission. This address only offers read tools.                                                                                       | [Linear MCP](https://linear.app/docs/mcp)                                                                                      |
| Linear (read and write)      | `https://mcp.linear.app/mcp`          | API key                 | A Linear API key. Agents can create and change issues, so check each tool's class on the review step.                                                                      | [Linear MCP](https://linear.app/docs/mcp)                                                                                      |
| GitLab.com                   | `https://gitlab.com/api/v4/mcp`       | Access token            | A fine-grained personal access token with the Execute permission on the MCP tool; other token types are refused. For your own GitLab, replace `gitlab.com` in the address. | [GitLab MCP server](https://docs.gitlab.com/user/model_context_protocol/mcp_server/)                                           |
| Notion                       | `https://mcp.notion.com/mcp`          | MCP token               | A workspace owner creates an MCP token in the Notion developer portal. Only Business and Enterprise plans have them.                                                       | [Notion MCP](https://developers.notion.com/guides/mcp/get-started-with-mcp)                                                    |
| Atlassian (Jira, Confluence) | `https://mcp.atlassian.com/v2/mcp`    | Service account API key | A service account API key. Your Atlassian admin must allow API token sign-in. A personal API token does not work here.                                                     | [Atlassian API token sign-in](https://support.atlassian.com/atlassian-ai-gateway/docs/configure-authentication-via-api-token/) |
| Slack (your own Slack app)   | `https://mcp.slack.com/mcp`           | User token              | Slack's guide signs in with OAuth through your own Slack app. A user token from an internal app that your admin approved for MCP may also work. **This is untested.**      | [Slack MCP server](https://docs.slack.dev/ai/slack-mcp-server/)                                                                |

Why two Linear entries: the read-only address cannot offer write tools, so a mistake in the review step cannot give an agent write access. Prefer it until you need to write.

## What this route cannot do

- **Sign in with OAuth.** A custom connector takes a pasted token only. A vendor that offers only OAuth (Sentry, Google Workspace) does not fit. A listed connector (GitHub today) signs in with OAuth, and each new one needs a client registered by hand and a release. For GitHub, Magnet asks for the scopes `read:user repo`, and adds `workflow` when you turn on write access. GitHub's `repo` scope itself allows writing to private repositories, so the token can do more than read even before you turn on write access.
- **Send a token any other way.** The dialog sends `Authorization: Bearer <token>` only. A vendor that wants Basic authentication or its own header cannot be reached. This is why Atlassian needs a service account key and not a personal token.
- **Hold a session.** Magnet's MCP client sends one stateless request per call. A server that needs a handshake first fails at **Preview tools**. Whether each vendor above accepts this has not been tested.

## If it fails

| What you see                                                                   | Meaning                                                                       | What to do                                                                      |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Enter an https:// address.                                                     | The address does not start with `https://` or has a space.                    | Fix the address.                                                                |
| Paste the key to continue. This server does not work without one.              | A vendor entry needs a token and the field was empty.                         | Paste the token and choose **Preview tools** again.                             |
| The key can only use printable characters without spaces.                      | The token has a space, a line break or a non-ASCII character.                 | Copy it again without surrounding spaces.                                       |
| Could not read the tools of that server. Check the address and try again.      | The server did not answer as an MCP server, or it refused the token.          | Check the address and that the token has the permission in the table.           |
| Connecting stopped: could not …, followed by a step                            | One step failed: store the key, read the server tools or register the server. | Try again. If it says **Cleanup also failed**, remove the connection to finish. |
| The server's tools changed since you reviewed them. Go back and preview again. | The server changed its tools between **Preview tools** and **Register**.      | Choose **Back**, paste the token and preview again.                             |
| No tool can be registered: every tool has lint findings.                       | Nothing on the server passes Magnet's check.                                  | Nothing to fix on your side. Tell the vendor or use another server.             |

## Not covered here

- **Composio** (one project key for many apps) is proposed in [#1017](https://github.com/SCD-24/magnet/issues/1017) and not built.
- **Slack as a listed connector** is also proposed in #1017 and not built, so there is nothing to document for it yet.
- **A smaller Compose stack** is only started in #1017. The Temporal web UI (port 8233) no longer runs by default; add it with `docker compose --profile temporal-ui up -d`. The channel gateway was already opt-in (`--profile apps`). An opt-in light override, `deploy/compose/light.yml`, also removes MinIO and the computer services; SPIRE still runs. It is not run on Docker yet. See the light override section in `docs/release-notes.md`.

## Where this is in the code

The vendor entries are in `apps/web-app/src/connections/connectorTemplates.ts`. When you change an address or a guide link there, change the table above. `scripts/connector-docs.test.mjs` fails if they differ.
