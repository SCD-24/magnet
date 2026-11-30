import { ProfileConflictError } from '../../agentsApi';
import { ApiError } from '../../api';
import { resetSkewState, setWebBuild } from '../../version/skewState';
import { chatContext, lastCard, roomContext, run } from './commandContext-harness';
import { settingsCommands } from './settingsCommands';

const MODEL = { provider: 'p', model: 'm', display_name: 'M', default_for: [] };

function fakes(over: { effort?: string | null; supports?: boolean } = {}) {
  const detail = {
    id: 'A1',
    version: 3,
    effort: over.effort,
    model_provider: 'p',
    model_id: 'm',
    effective_model: { provider: 'p', model: 'm', source: 'agent', status: 'ok' },
  };
  const models = [{ ...MODEL, supports_effort: over.supports ?? true }];
  return {
    getAgentDetail: jest.fn().mockResolvedValue(detail),
    getAgent: jest.fn().mockResolvedValue({ ...detail, effort: 'low' }),
    listModels: jest.fn().mockResolvedValue({ models }),
    agentEffort: { putAgentEffort: jest.fn().mockResolvedValue({ id: 'A1' }) },
    feedback: {
      createFeedback: jest.fn().mockResolvedValue({ id: 'F1' }),
      listAdminFeedback: jest.fn(),
    },
  };
}

function chat(api = fakes()) {
  const base = chatContext();
  return { ...base, api: { ...base.api, ...api }, onAgentSaved: jest.fn() };
}

function room(api = fakes()) {
  const base = roomContext();
  return { ...base, api: { ...base.api, ...api } };
}

const effort = (ctx: Parameters<typeof run>[2], text = '') =>
  run(settingsCommands, 'effort', ctx, { text, raw: text });
const feedback = (ctx: Parameters<typeof run>[2], raw: string) =>
  run(settingsCommands, 'feedback', ctx, { text: raw, raw });

describe('/effort', () => {
  it.each([
    ['high', 'high'],
    [undefined, 'default'],
  ])('shows the current effort (%s)', async (current, shown) => {
    const ctx = chat(fakes({ effort: current }));
    await effort(ctx);
    expect(lastCard(ctx).title).toBe(`Effort of @dev: ${shown}`);
    expect(ctx.api.agentEffort.putAgentEffort).not.toHaveBeenCalled();
  });

  it.each([
    ['HIGH', 'high', 'high'],
    ['default', null, 'default'],
  ])('saves %s with the version read and hands the app the agent', async (typed, sent, shown) => {
    const ctx = chat();
    await effort(ctx, typed);
    expect(ctx.api.agentEffort.putAgentEffort).toHaveBeenCalledWith('A1', sent, 3);
    expect(lastCard(ctx).title).toBe(`Effort of @dev set to ${shown}`);
    expect(ctx.onAgentSaved).toHaveBeenCalledWith({ id: 'A1' });
  });

  it('rejects an unknown level without calling the API', async () => {
    const ctx = chat();
    await effort(ctx, 'max');
    expect(lastCard(ctx)).toMatchObject({ title: 'Unknown effort max', tone: 'error' });
    expect(ctx.api.getAgentDetail).not.toHaveBeenCalled();
  });

  it.each(['', 'high'])('says a model without effort has none (%j)', async (typed) => {
    const ctx = chat(fakes({ supports: false }));
    await effort(ctx, typed);
    expect(lastCard(ctx).title).toBe('This model has no effort setting');
    expect(ctx.api.agentEffort.putAgentEffort).not.toHaveBeenCalled();
  });

  it('says the same when the server answers effort_unsupported', async () => {
    const ctx = chat();
    ctx.api.agentEffort.putAgentEffort.mockRejectedValue(
      new ApiError(422, 'unknown', 'effort_unsupported'),
    );
    await effort(ctx, 'low');
    expect(lastCard(ctx).title).toBe('This model has no effort setting');
  });

  it('re-reads the agent after a stale version and tells the user', async () => {
    const ctx = chat();
    const stale = new ProfileConflictError(ctx.agent);
    ctx.api.agentEffort.putAgentEffort.mockRejectedValue(stale);
    await effort(ctx, 'high');
    expect(ctx.api.getAgent).toHaveBeenCalledWith('A1');
    expect(lastCard(ctx).title).toBe('Effort of @dev not changed');
    expect(lastCard(ctx).body).toContain('Current: low');
    expect(ctx.onAgentSaved).toHaveBeenCalledWith(expect.objectContaining({ effort: 'low' }));
  });

  it('turns another failure into an error notice', async () => {
    const ctx = chat();
    ctx.api.agentEffort.putAgentEffort.mockRejectedValue(new ApiError(500, 'unknown'));
    await effort(ctx, 'high');
    expect(lastCard(ctx)).toMatchObject({ title: 'Could not change the effort', tone: 'error' });
  });

  it('acts on the @handle member of a room and asks for one among several', async () => {
    const ctx = room();
    await run(settingsCommands, 'effort', ctx, { handle: 'ops', text: 'low', raw: '@ops low' });
    expect(ctx.api.agentEffort.putAgentEffort).toHaveBeenCalledWith('A2', 'low', 3);
    await effort(ctx, 'low');
    expect(lastCard(ctx).title).toBe('Say which agent');
  });

  it('needs no @handle in a room with one member', async () => {
    const ctx = room();
    await effort({ ...ctx, members: [ctx.agents[1]!] }, 'medium');
    expect(ctx.api.agentEffort.putAgentEffort).toHaveBeenCalledWith('A2', 'medium', 3);
  });
});

describe('/feedback', () => {
  beforeEach(() => window.history.pushState({}, '', '/chat/x?token=secret#frag'));
  afterEach(() => {
    window.history.pushState({}, '', '/');
    resetSkewState();
  });

  it('sends the report with its thread, agent and client, then confirms', async () => {
    setWebBuild({ version: '1.2.0' });
    const ctx = chat();
    await feedback(ctx, 'Bug it\nbroke');
    expect(ctx.api.feedback.createFeedback).toHaveBeenCalledWith({
      kind: 'bug',
      text: 'it\nbroke',
      threadId: 'TH1',
      agentId: 'A1',
      client: { userAgent: window.navigator.userAgent, path: '/chat/x', appVersion: '1.2.0' },
    });
    expect(lastCard(ctx).title).toBe('Feedback sent');
  });

  it.each([
    ['idea more colour', 'idea', 'more colour'],
    ['bugs everywhere', 'other', 'bugs everywhere'],
    ['@dev is great', 'other', '@dev is great'],
  ])('reads the kind of %j', async (raw, kind, text) => {
    const ctx = room();
    await feedback(ctx, raw);
    const [sent] = ctx.api.feedback.createFeedback.mock.lastCall as [Record<string, unknown>];
    expect(sent).toMatchObject({ kind, text, threadId: 'TH1' });
    expect(sent).not.toHaveProperty('agentId');
    expect(sent.client).not.toHaveProperty('appVersion');
  });

  it.each(['', 'bug', 'idea   '])('asks for text for %j', async (raw) => {
    const ctx = chat();
    await feedback(ctx, raw);
    expect(lastCard(ctx).title).toBe('Write your feedback');
    expect(ctx.api.feedback.createFeedback).not.toHaveBeenCalled();
  });

  it('accepts 5000 characters and refuses more', async () => {
    const ctx = chat();
    await feedback(ctx, `bug ${'a'.repeat(5000)}`);
    await expect(feedback(ctx, 'a'.repeat(5001))).rejects.toThrow('at most 5000 characters');
    expect(ctx.api.feedback.createFeedback).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new ApiError(429, 'unknown', 'rate_limited'), 'Try again later'],
    [new ApiError(500, 'unknown'), 'was not sent'],
    [new ApiError(401, 'unauthorized'), 'session expired'],
  ])('fails with a sentence, so the draft is kept (%s)', async (error, sentence) => {
    const ctx = chat();
    ctx.api.feedback.createFeedback.mockRejectedValue(error);
    await expect(feedback(ctx, 'hello')).rejects.toThrow(sentence);
    expect(ctx.notify).not.toHaveBeenCalled();
  });
});
