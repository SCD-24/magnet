import { loadConfig } from '@magnet/service-kit';
import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { buildCodeHosts, devRoleFields, devRoleFor } from './dev-role.js';
import { listedConnectorSchema } from './listed-connectors.js';

const connector = listedConnectorSchema.parse({
  id: 'example',
  name: 'Example',
  toolPrefix: 'example',
  endpoint: 'https://mcp.example.org/mcp/',
  auth: {
    type: 'oauth2',
    authorizationUrl: 'https://git.example.org/login/authorize',
    tokenUrl: 'https://git.example.org/login/token',
    refresh: true,
    readScopes: ['read'],
    writeScopes: ['write'],
  },
  codeHost: { webHost: 'git.example.org', gitHosts: ['git.example.org'], apiHosts: [] },
  tools: [
    { name: 'list_refs', toolset: 'repos', riskClass: 'read', description: 'Lists refs.' },
    {
      name: 'merge_change',
      toolset: 'changes',
      riskClass: 'write-irreversible',
      description: 'Merges a change.',
      devRole: 'merge_pr',
      devArgs: { owner: 'org', repo: 'project', number: 'id' },
      headProbe: {
        tool: 'list_refs',
        args: { org: '$owner' },
        shaPointer: '/head/sha',
        refPointer: '/head/ref',
        baseRefPointer: '/base/ref',
      },
    },
  ],
});
const all = [connector];

describe('devRoleFor', () => {
  it('gives a role when the URL equals the endpoint and the tool has a devRole', () => {
    const f = devRoleFor(all, 'https://mcp.example.org/mcp/', 'merge_change');
    expect(f).toMatchObject({
      devRole: 'merge_pr',
      codeWebHost: 'git.example.org',
      foldRepoCase: false,
      baseProbe: undefined,
      headProbe: { mcpTool: 'list_refs', refPointer: '/head/ref', baseRefPointer: '/base/ref' },
    });
  });

  it('compares parsed hrefs: host case and default port do not matter', () => {
    expect(devRoleFor(all, 'HTTPS://MCP.example.org:443/mcp/', 'merge_change')).toBeDefined();
  });

  it('gives none for another URL, another path, an unparsable URL or a tool without a role', () => {
    expect(devRoleFor(all, 'https://mcp.example.net/mcp/', 'merge_change')).toBeUndefined();
    expect(devRoleFor(all, 'https://mcp.example.org/mcp', 'merge_change')).toBeUndefined();
    expect(devRoleFor(all, 'not a url', 'merge_change')).toBeUndefined();
    expect(devRoleFor(all, 'https://mcp.example.org/mcp/', 'list_refs')).toBeUndefined();
    expect(devRoleFor(all, 'https://mcp.example.org/mcp/', 'nope')).toBeUndefined();
  });

  it('gives none when the connector has no codeHost', () => {
    const bare = { ...connector, codeHost: undefined };
    expect(devRoleFor([bare], connector.endpoint, 'merge_change')).toBeUndefined();
  });
});

describe('devRoleFields', () => {
  it('is filled from the catalogue', () => {
    const f = devRoleFields({ connectors: all }, connector.endpoint, 'merge_change');
    expect(f.devRole).toBe('merge_pr');
  });

  it('ignores NATIVE_DEVELOPMENT=false: the catalogue alone decides', () => {
    const config = loadConfig(configSchema, { NATIVE_DEVELOPMENT: 'false' });
    expect(config).not.toHaveProperty('NATIVE_DEVELOPMENT');
    const url = connector.endpoint;
    expect(devRoleFields({ connectors: all }, url, 'merge_change').devRole).toBe('merge_pr');
    expect(buildCodeHosts(all).hosts).toHaveLength(1);
    expect(devRoleFields(undefined, url, 'merge_change')).toMatchObject({
      devRole: '',
      devArgs: {},
      codeWebHost: '',
      foldRepoCase: false,
    });
  });
});

describe('buildCodeHosts', () => {
  it('lists the code host of every connector that has one', () => {
    const bare = { ...connector, id: 'bare', codeHost: undefined };
    expect(buildCodeHosts([connector, bare])).toEqual({
      hosts: [
        {
          webHost: 'git.example.org',
          gitHosts: ['git.example.org'],
          apiHosts: [],
          foldCase: false,
        },
      ],
    });
  });
});
