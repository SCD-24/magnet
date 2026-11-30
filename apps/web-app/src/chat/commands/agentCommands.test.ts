import { ApiError } from '../../api';
import { ADA, BOB, setup } from './agentCommands-harness';

describe('agent targeting', () => {
  it.each([
    ['/skills', 'overview', 'skills'],
    ['/tools', 'overview', 'connections'],
    ['/mcp', 'overview', 'connections'],
    ['/permissions', 'overview', 'permissions'],
    ['/delegates', 'overview', 'delegates'],
    ['/profile', 'overview', 'profile'],
    ['/computer', 'computer', 'computer'],
  ])('%s opens the panel of the chat agent', async (input, tab, section) => {
    const { send, openPanelTab } = setup();
    await send(input);
    expect(openPanelTab).toHaveBeenCalledWith(tab, { agentId: ADA.id, section });
  });

  it.each(['/schedule', '/routine @ADA'])('%s opens the routine dialog', async (input) => {
    const { send, openRoutineDialog } = setup();
    await send(input);
    expect(openRoutineDialog).toHaveBeenCalledWith(ADA.id);
  });

  it('refuses another agent in a 1:1 chat', async () => {
    const { send, last, openPanelTab } = setup();
    await send('/profile @bob');
    expect(openPanelTab).not.toHaveBeenCalled();
    expect(last().title).toContain('@ada only');
  });

  it('takes the handle in a room, optional with one member', async () => {
    const two = setup({}, [ADA, BOB]);
    await two.send('/profile @Bob');
    expect(two.openPanelTab).toHaveBeenCalledWith('overview', {
      agentId: BOB.id,
      section: 'profile',
    });
    const one = setup({}, [BOB]);
    await one.send('/schedule');
    expect(one.openRoutineDialog).toHaveBeenCalledWith(BOB.id);
  });

  it.each([
    ['/profile', [ADA, BOB], 'Say which agent', 'Members: @ada, @bob'],
    ['/profile @bob', [ADA], '@bob is not in this room', 'Members: @ada'],
    ['/profile', [], 'Say which agent', 'This room has no agents.'],
  ])('%s in a room explains why nothing opens', async (input, members, title, body) => {
    const { send, last, openPanelTab } = setup({}, members);
    await send(input);
    expect(openPanelTab).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ title, body, tone: 'error' });
  });
});

const OPUS = { provider: 'anthropic', model: 'opus', display_name: 'Opus', default_for: [] };
const ROUTED = { ...OPUS, provider: 'openrouter' };
const PINNED = { model_provider: 'anthropic', model_id: 'old', version: 7 };

function modelApi(models = [OPUS, ROUTED]) {
  return {
    listModels: jest.fn().mockResolvedValue({ models }),
    getAgentDetail: jest.fn().mockResolvedValue({
      model_provider: null,
      model_id: null,
      effective_model: { provider: 'openai', model: 'gpt' },
    }),
    getAgent: jest.fn().mockResolvedValue(PINNED),
    setAgentModel: jest.fn().mockResolvedValue(PINNED),
  };
}

describe('/model', () => {
  it('shows the current model and pages through the catalogue', async () => {
    const models = Array.from({ length: 25 }, (_, i) => ({ ...OPUS, model: `m${String(i)}` }));
    const { send, last } = setup(modelApi(models));
    await send('/model');
    expect(last().body).toContain('Current: openai/gpt (default)');
    expect(last().items).toHaveLength(20);
    last().actions?.[0]?.run();
    expect(last().items).toHaveLength(5);
    expect(last().actions).toEqual([]);
  });

  it('pins the named model with the version read and hands the app the saved agent', async () => {
    const api = modelApi();
    const { send, last, onAgentSaved } = setup(api);
    await send('/model openrouter/opus');
    expect(api.setAgentModel).toHaveBeenCalledWith(ADA.id, {
      provider: 'openrouter',
      model: 'opus',
      expected_version: 7,
    });
    expect(last().title).toBe('Model of @ada set to openrouter/opus');
    expect(onAgentSaved).toHaveBeenCalledWith(PINNED);
  });

  it.each([
    ['Opus', 'More than one model'],
    ['nope', 'No model named nope'],
  ])('saves nothing for the name %s', async (name, title) => {
    const api = modelApi();
    const { send, last } = setup(api);
    await send(`/model ${name}`);
    expect(api.setAgentModel).not.toHaveBeenCalled();
    expect(last().title).toContain(title);
  });

  it('re-reads the agent and says so on 409', async () => {
    const api = modelApi([OPUS]);
    const agent = {
      ...{ id: 'a1', handle: 'ada', status: 'active', title: '', description: '' },
      ...{ instructions: '', modelClass: '', ...PINNED },
    };
    const body = { code: 'version_conflict', message: 'stale', agent };
    api.setAgentModel.mockRejectedValue(new ApiError(409, 'conflict', 'version_conflict', body));
    const { send, last, onAgentSaved } = setup(api);
    await send('/model opus');
    expect(api.getAgent).toHaveBeenCalledTimes(2);
    expect(onAgentSaved).toHaveBeenCalledWith(PINNED);
    expect(last().body).toContain('changed elsewhere. Current: anthropic/old');
    expect(last().tone).toBe('error');
  });

  it('reports a failed load', async () => {
    const api = modelApi();
    api.listModels.mockRejectedValue(new Error('down'));
    const { send, last } = setup(api);
    await send('/model');
    expect(last()).toMatchObject({ title: 'Could not load the models', tone: 'error' });
  });
});
