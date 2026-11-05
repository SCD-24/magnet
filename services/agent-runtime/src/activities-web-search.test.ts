import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import type { DescribedTool, RuntimeActivityDeps } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

const memory = {
  buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }),
};
const base: DescribedTool = {
  modelName: 'web__fetch',
  toolId: 'web_fetch',
  version: 1,
  action: 'fetch',
  toolRef: 'web_fetch@1:fetch',
  description: 'd',
  inputSchemaJson: '{"type":"object"}',
  destination: '',
  credentialHandle: '',
};
const fetchTool = base;
const searchTool: DescribedTool = {
  ...base,
  modelName: 'web__search',
  toolId: 'web_search',
  action: 'search',
  toolRef: 'web_search@1:search',
  credentialHandle: 'web-search',
  destinationArg: 'url',
};
const WITH_SEARCH = [
  { toolId: 'web_fetch', version: 1, actions: ['fetch'] },
  { toolId: 'web_search', version: 1, actions: ['search'] },
];

type Has = NonNullable<RuntimeActivityDeps['providerConnections']>['hasCredentials'];

async function run(opts: {
  extra?: Partial<RuntimeActivityDeps>;
  catalog?: DescribedTool[];
  refs?: typeof WITH_SEARCH;
}) {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  const client = { query, release: vi.fn() };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const warn = vi.fn();
  const agents = {
    getAgent: vi.fn().mockResolvedValue({
      instructions: 'i',
      modelClass: 'triage',
      tools: opts.refs ?? WITH_SEARCH,
    }),
  };
  const tools = {
    describeTools: vi.fn().mockResolvedValue({ tools: opts.catalog ?? [fetchTool, searchTool] }),
  };
  const acts = createRuntimeActivities({
    ...{ pool, memory, agents, tools, logger: { warn } },
    computerConfigured: true,
    filesConfigured: true,
    ...opts.extra,
  });
  const out = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: TASK });
  const disabled = warn.mock.calls
    .map((c) => c[0] as { event: string; reason?: string })
    .filter((e) => e.event === 'web_search.disabled');
  return { out, disabled, names: out.tools.map((t) => t.modelName) };
}

const hasCreds = (present: string[]) => vi.fn<Has>().mockResolvedValue({ present });

describe('buildContext web_search gating', () => {
  it('offers web__fetch and web__search when provider is set and the key is present', async () => {
    const hasCredentials = hasCreds(['web-search']);
    const { names, disabled } = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials } },
    });
    expect(names).toEqual(['web__fetch', 'web__search']);
    expect(disabled).toEqual([]);
    expect(hasCredentials).toHaveBeenCalledWith({ userId: USER, handles: ['web-search'] });
  });

  it('drops only web__search and logs no_credential once when the key is absent', async () => {
    const { names, disabled } = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials: hasCreds([]) } },
    });
    expect(names).toEqual(['web__fetch']);
    expect(disabled).toHaveLength(1);
    expect(disabled[0]).toMatchObject({ reason: 'no_credential', agentId: AGENT, filtered: 1 });
  });

  it('sets webSearchNeedsKey only when the key is the sole thing missing', async () => {
    const hasCredentials = hasCreds(['web-search']);
    const providerConnections = { hasCredentials };
    const noKey = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials: hasCreds([]) } },
    });
    expect(noKey.out.context.webSearchNeedsKey).toBe(true);
    const keyed = await run({ extra: { webSearchProvider: 'brave', providerConnections } });
    expect(keyed.out.context).not.toHaveProperty('webSearchNeedsKey');
    const noProvider = await run({ extra: { providerConnections } });
    expect(noProvider.out.context).not.toHaveProperty('webSearchNeedsKey');
    const unchecked = await run({ extra: { webSearchProvider: 'brave' } });
    expect(unchecked.out.context).not.toHaveProperty('webSearchNeedsKey');
    expect(noKey.out.context).not.toHaveProperty('webSearchUnavailable');
    const noSearch = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials: hasCreds([]) } },
      catalog: [fetchTool],
      refs: [WITH_SEARCH[0] as (typeof WITH_SEARCH)[0]],
    });
    expect(noSearch.out.context).not.toHaveProperty('webSearchNeedsKey');
  });

  it('sets webSearchUnavailable, not webSearchNeedsKey, when the key check cannot run', async () => {
    const noClient = await run({ extra: { webSearchProvider: 'brave' } });
    expect(noClient.out.context.webSearchUnavailable).toBe(true);
    expect(noClient.out.context).not.toHaveProperty('webSearchNeedsKey');
    const failing = vi.fn().mockRejectedValue(new Error('gateway down'));
    const failed = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials: failing } },
    });
    expect(failed.names).toEqual(['web__fetch']);
    expect(failed.out.context.webSearchUnavailable).toBe(true);
    const noProvider = await run({
      extra: { providerConnections: { hasCredentials: hasCreds([]) } },
    });
    expect(noProvider.out.context).not.toHaveProperty('webSearchUnavailable');
  });

  it('reports no_provider without calling HasCredentials when the provider is unset', async () => {
    const hasCredentials = hasCreds(['web-search']);
    const { names, disabled } = await run({ extra: { providerConnections: { hasCredentials } } });
    expect(names).toEqual(['web__fetch']);
    expect(disabled.map((e) => e.reason)).toEqual(['no_provider']);
    expect(hasCredentials).not.toHaveBeenCalled();
  });

  it('fails closed with credential_check_unavailable when the client errors; turn succeeds', async () => {
    const hasCredentials = vi.fn<Has>().mockRejectedValue(new Error('boom'));
    const { out, names, disabled } = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials } },
    });
    expect(out.instructions).toBe('i');
    expect(names).toEqual(['web__fetch']);
    expect(disabled.map((e) => e.reason)).toEqual(['credential_check_unavailable']);
  });

  it('fails closed with credential_check_unavailable when the client is unset', async () => {
    const { out, names, disabled } = await run({ extra: { webSearchProvider: 'brave' } });
    expect(out.instructions).toBe('i');
    expect(names).toEqual(['web__fetch']);
    expect(disabled.map((e) => e.reason)).toEqual(['credential_check_unavailable']);
  });

  it('never calls HasCredentials for an agent without web_search', async () => {
    const hasCredentials = hasCreds(['web-search']);
    const { names, disabled } = await run({
      extra: { webSearchProvider: 'brave', providerConnections: { hasCredentials } },
      catalog: [fetchTool],
      refs: [WITH_SEARCH[0] as (typeof WITH_SEARCH)[0]],
    });
    expect(names).toEqual(['web__fetch']);
    expect(disabled).toEqual([]);
    expect(hasCredentials).not.toHaveBeenCalled();
  });

  it('copies the risk class from the catalog only when non-empty', async () => {
    const { out } = await run({
      extra: {
        webSearchProvider: 'brave',
        providerConnections: { hasCredentials: hasCreds(['web-search']) },
      },
      catalog: [
        { ...fetchTool, risk: 'read' },
        { ...searchTool, risk: '' },
      ],
    });
    expect(out.tools[0]?.risk).toBe('read');
    expect(out.tools[1]).not.toHaveProperty('risk');
  });

  it('copies destinationArg from the catalog only when non-empty', async () => {
    const { out } = await run({
      extra: {
        webSearchProvider: 'brave',
        providerConnections: { hasCredentials: hasCreds(['web-search']) },
      },
      catalog: [
        { ...fetchTool, destinationArg: 'url' },
        { ...searchTool, destinationArg: '' },
      ],
    });
    expect(out.tools[0]?.destinationArg).toBe('url');
    expect(out.tools[1]).not.toHaveProperty('destinationArg');
  });
});
