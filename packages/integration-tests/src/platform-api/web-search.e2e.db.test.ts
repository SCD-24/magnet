/**
 * Web search key end to end on real Postgres: PUT / GET / DELETE of the caller's web-search key
 * through platform-api and the real model-gateway ProviderConnections handler, checked against
 * agent-runtime's web_search gate, which asks the same gateway whether the user has a key.
 */
import type { AgentTool } from '@magnet/runtime-contracts';
import {
  DEFAULT_AGENT_TOOLS,
  PutWebSearchApiKeyResponse,
  WebSearchStatus,
} from '@magnet/api-contract';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { contextFlags } from '../../../../services/agent-runtime/src/context-flags.js';
import { withoutDisabledWebSearch } from '../../../../services/agent-runtime/src/web-search-gate.js';
import {
  WEB_SEARCH_NEEDS_KEY_NOTICE,
  WEB_SEARCH_NEEDS_KEY_REPLY,
  promptContext,
} from '../../../../services/agent-worker/src/activities/prompt-context.js';
import { startE2E } from './model-e2e-harness.js';
import type { E2E, E2EUser } from './model-e2e-harness.js';

type Harness = E2E & { stop(): Promise<void> };

const KEY_HINT_LENGTH = 4;
const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;

const tool = (toolRef: string): AgentTool => ({
  modelName: toolRef.split('@')[0] ?? toolRef,
  toolRef,
  toolId: toolRef.split('@')[0] ?? toolRef,
  version: 1,
  action: 'run',
  description: 'test tool',
  inputSchema: {},
  destination: 'https://example.invalid',
  credentialHandle: '',
});
const TOOLS = [tool('web_search@1'), tool('web_fetch@1')];

describe.skipIf(!process.env.DATABASE_URL)('web search key against the agent-runtime gate', () => {
  let e2e: Harness;
  beforeAll(async () => {
    e2e = await startE2E({ webSearchProvider: 'brave' });
  });
  afterAll(async () => {
    await e2e.stop();
  });
  beforeEach(() => {
    e2e.reset();
  });

  const warnings: Record<string, unknown>[] = [];
  const logger = {
    warn: (obj: object): void => void warnings.push(obj as Record<string, unknown>),
  };
  const gate = (
    user: E2EUser,
    webSearchProvider: string | null = 'brave',
    tools: AgentTool[] = TOOLS,
  ) =>
    withoutDisabledWebSearch(
      {
        ...(webSearchProvider === null ? {} : { webSearchProvider }),
        providerConnections: e2e.gateway.connections,
        logger,
      },
      tools,
      { userId: user.userId, agentId: String(user.agentId) },
    );
  /** The tools of the user's default agent, as the registry stores its seeded first-party defaults. */
  const defaultAgentTools = async (user: E2EUser): Promise<AgentTool[]> => {
    if (user.agentId === null) throw new Error('signed-in user has no default agent');
    const agent = await e2e.registry.agents.getAgent({
      userId: user.userId,
      agentId: user.agentId,
    });
    return agent.tools.flatMap((ref) =>
      ref.actions.map((action) => tool(`${ref.toolId}@${String(ref.version)}:${action}`)),
    );
  };
  const refs = (tools: AgentTool[]): string[] => tools.map((t) => t.toolRef);
  const listing = async (user: E2EUser): Promise<{ text: string; webSearch: unknown }> => {
    const res = await e2e.api(user, 'GET', '/v1/model-providers');
    expect(res.status).toBe(HTTP_OK);
    const text = await res.text();
    return { text, webSearch: (JSON.parse(text) as { webSearch: unknown }).webSearch };
  };

  it('saves, lists and removes the key, and the gate follows it per user', async () => {
    const user = await e2e.signIn();
    const other = await e2e.signIn();
    const key = `brave-${ulid()}`;
    warnings.length = 0;

    const put = await e2e.connectKey(user, 'web-search', key);
    expect(put.status).toBe(HTTP_OK);
    const body = (await put.json()) as unknown;
    expect(PutWebSearchApiKeyResponse.safeParse(body).success).toBe(true);

    const saved = await listing(user);
    expect(WebSearchStatus.safeParse(saved.webSearch).success).toBe(true);
    expect(saved.webSearch).toEqual({
      available: true,
      connected: true,
      keyHint: key.slice(-KEY_HINT_LENGTH),
    });
    expect(saved.text).not.toContain(key);

    const offered = await gate(user);
    expect(refs(offered.tools)).toEqual(['web_search@1', 'web_fetch@1']);
    expect(offered).toMatchObject({ needsKey: false, unavailable: false });
    expect(warnings).toEqual([]);

    const del = await e2e.api(user, 'DELETE', '/v1/model-providers/web-search');
    expect(del.status).toBe(HTTP_NO_CONTENT);
    expect((await listing(user)).webSearch).toEqual({
      available: true,
      connected: false,
      keyHint: null,
    });

    const dropped = await gate(user);
    expect(refs(dropped.tools)).toEqual(['web_fetch@1']);
    expect(dropped).toMatchObject({ needsKey: true, unavailable: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ event: 'web_search.disabled', reason: 'no_credential' });

    const untouched = await gate(other);
    expect(refs(untouched.tools)).toEqual(['web_fetch@1']);
    expect(untouched.needsKey).toBe(true);
  });

  it('a user who never added a key: web_search dropped, flag set, prompt notice shown', async () => {
    const user = await e2e.signIn();
    warnings.length = 0;
    const tools = await defaultAgentTools(user);
    expect(refs(tools)).toContain('web_search@1:search');
    const r = await gate(user, 'brave', tools);
    const computerGrant = DEFAULT_AGENT_TOOLS.find((grant) => grant.tool_id === 'computer');
    const computerRefs = (computerGrant?.actions ?? [])
      .map((action) => `computer@${String(computerGrant?.version)}:${action}`)
      .sort();
    expect(computerRefs).not.toHaveLength(0);
    expect(refs(r.tools).sort()).toEqual([
      ...computerRefs,
      'files@1:delete',
      'files@1:list',
      'files@1:read',
      'files@1:write',
      'rooms@1:list',
      'rooms@1:post',
      'rooms@1:read',
      'routines@1:create',
      'routines@1:delete',
      'routines@1:list',
      'routines@1:pause',
      'routines@1:resume',
      'routines@1:update',
      'skills@1:read',
      'web_fetch@1:fetch',
    ]);
    expect(r.needsKey).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ event: 'web_search.disabled', reason: 'no_credential' });
    const flags = contextFlags(true, false, { needsKey: r.needsKey, unavailable: r.unavailable });
    expect(flags.webSearchNeedsKey).toBe(true);
    const text = promptContext({ turns: [], memoryItems: [], ...flags });
    expect(text).toContain(WEB_SEARCH_NEEDS_KEY_NOTICE);
    expect(text).toContain(WEB_SEARCH_NEEDS_KEY_REPLY);

    expect((await e2e.connectKey(user, 'web-search', `brave-${ulid()}`)).status).toBe(HTTP_OK);
    const after = await gate(user, 'brave', tools);
    expect(refs(after.tools)).toContain('web_search@1:search');
    const afterFlags = contextFlags(true, false, {
      needsKey: after.needsKey,
      unavailable: after.unavailable,
    });
    expect(afterFlags.webSearchNeedsKey).toBeUndefined();
    expect(promptContext({ turns: [], memoryItems: [], ...afterFlags })).not.toContain(
      WEB_SEARCH_NEEDS_KEY_REPLY,
    );
  });

  it("one user's key does not enable web search for another", async () => {
    const user = await e2e.signIn();
    const other = await e2e.signIn();
    expect((await e2e.connectKey(user, 'web-search', `brave-${ulid()}`)).status).toBe(HTTP_OK);
    expect(refs((await gate(user)).tools)).toContain('web_search@1');
    expect(refs((await gate(other)).tools)).not.toContain('web_search@1');
    expect((await listing(other)).webSearch).toMatchObject({ connected: false });
  });

  it('drops web_search silently when the deployment has no provider, keeping web_fetch', async () => {
    const user = await e2e.signIn();
    expect((await e2e.connectKey(user, 'web-search', `brave-${ulid()}`)).status).toBe(HTTP_OK);
    warnings.length = 0;
    const result = await gate(user, null);
    expect(refs(result.tools)).toEqual(['web_fetch@1']);
    expect(result).toMatchObject({ needsKey: false, unavailable: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ reason: 'no_provider' });
  });
});
