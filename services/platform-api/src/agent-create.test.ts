import { Code, ConnectError } from '@connectrpc/connect';
import { CreateAgentRequest } from '@magnet/api-contract';
import { DEFAULT_INSTRUCTIONS } from '@magnet/api-contract/agent-defaults';
import { builtinAgentTemplate } from '@magnet/api-contract/agent-templates';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCreateSpec } from './agent-create.js';
import {
  AGENT,
  agentJson,
  baseUrl,
  body,
  CATALOGUE,
  createAgent,
  DEFAULT_MODEL,
  defaultSpec,
  getAgent,
  getDefinition,
  installHarness,
  listModels,
  padDefaultTools,
  post,
  resolveHandle,
  specBytes,
  sentSpec,
  start,
  USER,
} from './agent-create-harness.js';

installHarness();

describe('POST /v1/agents', () => {
  it('creates, reads back via Agents.getAgent, and answers 201 with Location', async () => {
    const res = await post({ ...body, provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(res.status).toBe(201);
    expect(res.headers.get('location')).toBe(`/v1/agents/${AGENT}`);
    expect(await res.json()).toEqual(agentJson);
    expect(createAgent).toHaveBeenCalledWith({
      userId: USER,
      handle: '@alice-dev',
      specJson: expect.any(Uint8Array) as unknown,
    });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
    expect(sentSpec()).toEqual(defaultSpec);
  });

  it('starts every new agent with the first-party tools in its allowlist', async () => {
    for (const role of ['coordinator', 'dev', 'design', 'qa', 'pm', 'custom']) {
      createAgent.mockClear();
      expect((await post({ handle: 'alice-dev', role })).status).toBe(201);
      expect((sentSpec() as { tools: unknown }).tools).toEqual([
        { tool_id: 'web_fetch', version: 1, actions: ['fetch'] },
        { tool_id: 'web_search', version: 1, actions: ['search'] },
        {
          tool_id: 'files',
          version: 1,
          actions: [
            'read',
            'view',
            'write',
            'list',
            'delete',
            'grep',
            'glob',
            'edit',
            'move',
            'delete_folder',
          ],
        },
        {
          tool_id: 'computer',
          version: 1,
          actions: [
            'move',
            'click',
            'type',
            'key',
            'scroll',
            'exec',
            'exec_root',
            'wait_for',
            'set_value',
            'ui_tree',
            'screenshot',
            'install_packages',
            'start_program',
            'list_programs',
            'program_logs',
            'stop_program',
            'keep_program_awake',
            'wake_when',
            'list_wakes',
            'cancel_wake',
            'read_page',
          ],
        },
        {
          tool_id: 'routines',
          version: 1,
          actions: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
        },
        { tool_id: 'skills', version: 1, actions: ['read', 'propose'] },
        { tool_id: 'secrets', version: 1, actions: ['request', 'list', 'send'] },
        { tool_id: 'rooms', version: 1, actions: ['list', 'read', 'post'] },
        { tool_id: 'memory', version: 1, actions: ['search'] },
        {
          tool_id: 'work_item',
          version: 1,
          actions: ['create', 'show', 'list', 'fact', 'state', 'handoff', 'update'],
        },
        { tool_id: 'resolve_link', version: 1, actions: ['resolve'] },
        { tool_id: 'linkedin_jobs', version: 1, actions: ['search', 'read'] },
      ]);
    }
  });

  it('gives each spec its own copy of the default tools', () => {
    const a = buildCreateSpec(CreateAgentRequest.parse(body), null);
    a.tools[0]?.actions.push('mutated');
    expect(buildCreateSpec(CreateAgentRequest.parse(body), null).tools[0]?.actions).toEqual([
      'fetch',
    ]);
  });

  it.each(['assistant', 'coordinator', 'design', 'pm', 'dev', 'qa'])(
    'creates from the %s template with General: no setup and no skill rows',
    async (template) => {
      expect((await post({ handle: 'alice-dev', title: 'Alice', template })).status).toBe(201);
      const texts = builtinAgentTemplate(template);
      const parsed = CreateAgentRequest.parse({ handle: 'alice-dev', title: 'Alice', template });
      expect(sentSpec()).toEqual(buildCreateSpec(parsed, DEFAULT_MODEL, undefined, texts));
      expect(getDefinition).not.toHaveBeenCalled();
    },
  );

  it('normalizes the handle and defaults the title to it', async () => {
    const res = await post({ handle: '@Alice-QA', role: 'qa' });
    expect(res.status).toBe(201);
    expect(createAgent.mock.calls[0]?.[0]).toMatchObject({ handle: '@alice-qa' });
    expect(sentSpec()).toMatchObject({
      name: 'alice-qa',
      description: 'Quality assurance engineer.',
    });
  });

  it('uses the registry default instructions and no description for custom', async () => {
    await post({ handle: 'alice-dev', role: 'custom' });
    const spec = sentSpec() as Record<string, unknown>;
    expect(spec.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(spec).not.toHaveProperty('description');
  });

  it('picks the COORDINATOR default model when none is given', async () => {
    expect((await post(body)).status).toBe(201);
    expect(sentSpec()).toMatchObject({ model: { provider: 'anthropic', id: 'claude-sonnet-4-5' } });
  });

  it('omits the model when the catalogue has no COORDINATOR default', async () => {
    listModels.mockResolvedValue({ models: [CATALOGUE[0]], degraded: false });
    expect((await post(body)).status).toBe(201);
    expect(sentSpec()).not.toHaveProperty('model');
  });

  it('omits the model when no gateway is configured', async () => {
    const s = await start(true, false);
    try {
      expect((await post(body, {}, `http://127.0.0.1:${s.port}`)).status).toBe(201);
      expect(sentSpec()).not.toHaveProperty('model');
    } finally {
      await s.close();
    }
  });

  it('keeps an explicit model instead of the default', async () => {
    await post({ ...body, provider: 'openai', model: 'gpt-4o' });
    expect(sentSpec()).toMatchObject({ model: { provider: 'openai', id: 'gpt-4o' } });
  });

  it('answers 503 unavailable when the gateway fails on the default lookup', async () => {
    listModels.mockRejectedValue(new ConnectError('x', Code.Unavailable));
    const res = await post(body);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('unavailable');
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe('POST /v1/agents and the tool action limit', () => {
  let undo = (): void => undefined;
  afterEach(() => undo());
  const replay = () => post(body, { 'idempotency-key': 'k1' });

  it('creates an agent that starts with 120 actions', async () => {
    undo = padDefaultTools(120);
    expect((await post(body)).status).toBe(201);
  });

  it('answers 400 too_many_actions for 121 and creates nothing', async () => {
    undo = padDefaultTools(121);
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: 'too_many_actions',
      message: 'an agent can hold at most 120 tool actions; this change would give it 121',
    });
    expect(createAgent).not.toHaveBeenCalled();
    expect(resolveHandle).not.toHaveBeenCalled();
  });

  it('still answers a replay of an agent already made with such a spec', async () => {
    undo = padDefaultTools(121);
    const spec = buildCreateSpec(CreateAgentRequest.parse(body), DEFAULT_MODEL);
    resolveHandle.mockResolvedValue({ agentId: AGENT, redirected: false });
    getDefinition.mockResolvedValue({ version: 1, specJson: specBytes(spec) });
    const res = await replay();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(agentJson);
    expect(createAgent).not.toHaveBeenCalled();
  });

  it.each([
    [Code.NotFound, 400, 'too_many_actions'],
    [Code.Unavailable, 503, 'registry_unavailable'],
  ])(
    'answers an over-limit keyed create whose lookup fails (%s) with %i',
    async (rpc, want, code) => {
      undo = padDefaultTools(121);
      resolveHandle.mockRejectedValue(new ConnectError('x', rpc));
      const res = await replay();
      expect(res.status).toBe(want);
      expect(await res.json()).toMatchObject({ code });
      expect(createAgent).not.toHaveBeenCalled();
    },
  );
});

describe('POST /v1/agents validation', () => {
  it.each([
    ['bad_json', '{nope'],
    ['unknown role', { ...body, role: 'admin' }],
    ['missing role', { handle: 'alice-dev' }],
    ['user_id', { ...body, user_id: USER }],
    ['owner_id', { ...body, owner_id: USER }],
    ['empty title', { ...body, title: '' }],
    ['non-string handle', { ...body, handle: 5 }],
  ])('400 invalid_body for %s', async (_name, raw) => {
    const res = await post(raw);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it.each(['a b', 'alice_dev', 'ab', 'a'.repeat(33), '-alice', 'alice-', '', '@everyone'])(
    '400 invalid_handle for %j',
    async (handle) => {
      const res = await post({ ...body, handle });
      expect(res.status).toBe(400);
      const { code, message } = (await res.json()) as { code: string; message: string };
      expect(code).toBe('invalid_handle');
      expect(message).toMatch(handle === '@everyone' ? /reserved/ : /3-32/);
      expect(createAgent).not.toHaveBeenCalled();
    },
  );

  it('400 model_incomplete for a provider without a model, and the reverse', async () => {
    for (const extra of [{ provider: 'anthropic' }, { model: 'claude-sonnet-4-5' }]) {
      const res = await post({ ...body, ...extra });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('model_incomplete');
    }
  });

  it('400 unknown_provider', async () => {
    const res = await post({ ...body, provider: 'acme', model: 'x' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('unknown_provider');
  });

  it('400 model_not_available when the pair is not in the catalogue', async () => {
    const res = await post({ ...body, provider: 'openai', model: 'nope' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('model_not_available');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('413 when the body is too large', async () => {
    const res = await post({ ...body, title: 't'.repeat(5000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
  });

  it.each(['', 'k'.repeat(129)])('400 invalid_body for Idempotency-Key %j', async (key) => {
    const res = await post(body, { 'idempotency-key': key });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('401 without a bearer token', async () => {
    const res = await fetch(`${baseUrl()}/v1/agents`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
  });
});
