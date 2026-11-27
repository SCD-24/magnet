import type { PreviewConnectorResponse } from '@magnet/api-contract';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CONNECTOR_TEMPLATES } from './connectorTemplates';
import { CustomConnectorDialog } from './CustomConnectorDialog';

const KEY = 'lin_api_Secret123';
const PREVIEW: PreviewConnectorResponse = {
  schema_hash: 'ab12cd34ef56',
  connection_id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C6',
  tools: [
    {
      name: 'list_issues',
      description: 'Lists issues.',
      input_schema: { type: 'object' },
      lint_findings: [],
      annotations: {},
      proposed_class: 'read',
    },
  ],
};

function open() {
  const api = {
    previewConnector: jest.fn().mockResolvedValue(PREVIEW),
    registerConnector: jest.fn(),
    deleteConnection: jest.fn().mockResolvedValue(undefined),
  };
  render(
    <CustomConnectorDialog
      api={api}
      onUnauthorized={jest.fn()}
      onClose={jest.fn()}
      onRegistered={jest.fn()}
    />,
  );
  return api;
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('vendor templates in the custom connector dialog', () => {
  it('starts with focus on Start from and an optional key', () => {
    open();
    const dialog = screen.getByRole('dialog', { name: 'Add a custom connector' });
    expect(within(dialog).getByLabelText('Start from')).toHaveFocus();
    expect(within(dialog).getByLabelText('API key (optional)')).toHaveAttribute(
      'aria-required',
      'false',
    );
    expect(within(dialog).getByLabelText('Server address')).toHaveValue('');
  });

  it('fills the address and name, asks for the token and links the vendor guide', async () => {
    const api = open();
    fill('Start from', 'linear-read');
    expect(screen.getByLabelText('Server address')).toHaveValue(
      'https://mcp.linear.app/mcp/readonly',
    );
    expect(screen.getByLabelText('Name')).toHaveValue('Linear');
    expect(screen.getByLabelText('API key (required)')).toHaveAttribute('aria-required', 'true');
    const guide = screen.getByRole('link', { name: 'Linear setup guide (opens in a new tab)' });
    expect(guide).toHaveAttribute('href', 'https://linear.app/docs/mcp');
    expect(guide).toHaveAttribute('rel', 'noopener noreferrer');
    fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
    expect(await screen.findByText(/Paste the key to continue/)).toBeVisible();
    expect(api.previewConnector).not.toHaveBeenCalled();
    fill('API key (required)', KEY);
    fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
    await screen.findByRole('heading', { name: 'Review the tools' });
    expect(api.previewConnector).toHaveBeenCalledWith({
      url: 'https://mcp.linear.app/mcp/readonly',
      api_key: KEY,
      name: 'Linear',
    });
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('marks the key invalid and moves focus to it when it is missing, then clears the mark on typing', async () => {
    open();
    fill('Start from', 'linear-read');
    const key = screen.getByLabelText('API key (required)');
    expect(key).toHaveAttribute('aria-invalid', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
    const error = await screen.findByText(/Paste the key to continue/);
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(key).toHaveFocus();
    expect(key.getAttribute('aria-describedby')).toMatch(/^connector-key-error /);
    expect(document.getElementById('connector-key-error')).toBe(error);
    fill('API key (required)', 'x');
    expect(key).toHaveAttribute('aria-invalid', 'false');
    expect(key.getAttribute('aria-describedby')).toBe('connector-key-help');
  });

  it('does not mark the key invalid for an address problem', async () => {
    open();
    fill('Start from', 'linear-read');
    fill('Server address', 'http://mcp.example.com/mcp');
    fill('API key (required)', KEY);
    fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
    await screen.findByText('Enter an https:// address.');
    expect(screen.getByLabelText('API key (required)')).toHaveAttribute('aria-invalid', 'false');
  });

  it('clears a typed key when the template changes and keeps the blank form optional', () => {
    open();
    fill('Start from', 'gitlab');
    expect(screen.getByLabelText('Access token (required)')).toBeVisible();
    fill('Access token (required)', KEY);
    fill('Start from', 'linear-write');
    expect(screen.getByLabelText('API key (required)')).toHaveValue('');
    fill('Start from', '');
    expect(screen.getByLabelText('API key (optional)')).toHaveAttribute('aria-required', 'false');
  });

  it('empties the address and name when going back to Any server', () => {
    open();
    fill('Start from', 'linear-read');
    fill('Start from', '');
    expect(screen.getByLabelText('Server address')).toHaveValue('');
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.getByLabelText('API key (optional)')).toBeVisible();
  });

  it('keeps an address and name the user typed when the template changes', () => {
    open();
    fill('Start from', 'gitlab');
    fill('Server address', 'https://git.example.com/api/v4/mcp');
    fill('Name', 'Our GitLab');
    fill('Start from', 'linear-read');
    expect(screen.getByLabelText('Server address')).toHaveValue(
      'https://git.example.com/api/v4/mcp',
    );
    expect(screen.getByLabelText('Name')).toHaveValue('Our GitLab');
    fill('Start from', '');
    expect(screen.getByLabelText('Server address')).toHaveValue(
      'https://git.example.com/api/v4/mcp',
    );
    expect(screen.getByLabelText('Name')).toHaveValue('Our GitLab');
  });

  it('keeps an address typed before any template was chosen and fills the empty name', () => {
    open();
    fill('Server address', 'https://mine.example.com/mcp');
    fill('Start from', 'linear-write');
    expect(screen.getByLabelText('Server address')).toHaveValue('https://mine.example.com/mcp');
    expect(screen.getByLabelText('Name')).toHaveValue('Linear');
  });

  it('replaces the previous template values with the next template', () => {
    open();
    fill('Start from', 'linear-read');
    fill('Start from', 'gitlab');
    expect(screen.getByLabelText('Server address')).toHaveValue('https://gitlab.com/api/v4/mcp');
    expect(screen.getByLabelText('Name')).toHaveValue('GitLab');
  });

  it('lets the address be edited after a template, for a self-hosted GitLab', () => {
    open();
    fill('Start from', 'gitlab');
    fill('Server address', 'https://git.example.com/api/v4/mcp');
    expect(screen.getByLabelText('Server address')).toHaveValue(
      'https://git.example.com/api/v4/mcp',
    );
  });

  describe.each([
    ['notion', 'Notion', 'https://mcp.notion.com/mcp', 'MCP token', /Business and Enterprise/],
    [
      'atlassian',
      'Atlassian',
      'https://mcp.atlassian.com/v2/mcp',
      'Service account API key',
      /personal API token does not work/,
    ],
    ['slack', 'Slack', 'https://mcp.slack.com/mcp', 'User token', /untested/],
  ])('the %s template', (id, name, url, tokenLabel, help) => {
    it('fills the address and name, requires the token and links the guide', async () => {
      const api = open();
      fill('Start from', id);
      expect(screen.getByLabelText('Server address')).toHaveValue(url);
      expect(screen.getByLabelText('Name')).toHaveValue(name);
      expect(screen.getByLabelText(`${tokenLabel} (required)`)).toHaveAttribute(
        'aria-required',
        'true',
      );
      expect(screen.getByText(help)).toBeVisible();
      const guide = screen.getByRole('link', { name: `${name} setup guide (opens in a new tab)` });
      expect(guide).toHaveAttribute('rel', 'noopener noreferrer');
      fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
      expect(await screen.findByText(/Paste the key to continue/)).toBeVisible();
      expect(api.previewConnector).not.toHaveBeenCalled();
      fill(`${tokenLabel} (required)`, KEY);
      fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
      await screen.findByRole('heading', { name: 'Review the tools' });
      expect(api.previewConnector).toHaveBeenCalledWith({ url, api_key: KEY, name });
    });

    it('is emptied by Any server and drops a key typed for it', () => {
      open();
      fill('Start from', id);
      fill(`${tokenLabel} (required)`, KEY);
      fill('Start from', '');
      expect(screen.getByLabelText('Server address')).toHaveValue('');
      expect(screen.getByLabelText('Name')).toHaveValue('');
      expect(screen.getByLabelText('API key (optional)')).toHaveValue('');
      expect(screen.getByLabelText('API key (optional)')).toHaveAttribute('aria-required', 'false');
    });

    it('keeps a typed address and name when the template changes', () => {
      open();
      fill('Start from', id);
      fill('Server address', 'https://mcp.example.com/mcp');
      fill('Name', 'Ours');
      fill('Start from', 'gitlab');
      expect(screen.getByLabelText('Server address')).toHaveValue('https://mcp.example.com/mcp');
      expect(screen.getByLabelText('Name')).toHaveValue('Ours');
      fill('Start from', '');
      expect(screen.getByLabelText('Server address')).toHaveValue('https://mcp.example.com/mcp');
    });

    it('is replaced by the next template when nothing was typed', () => {
      open();
      fill('Start from', 'linear-read');
      fill('Start from', id);
      expect(screen.getByLabelText('Server address')).toHaveValue(url);
      fill('Start from', 'gitlab');
      expect(screen.getByLabelText('Server address')).toHaveValue('https://gitlab.com/api/v4/mcp');
      expect(screen.getByLabelText('Name')).toHaveValue('GitLab');
    });
  });

  it('lists only https addresses with distinct ids', () => {
    const ids = CONNECTOR_TEMPLATES.map((template) => template.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const template of CONNECTOR_TEMPLATES) {
      expect(template.url).toMatch(/^https:\/\//);
      expect(template.docsUrl).toMatch(/^https:\/\//);
    }
  });
});
