import { act, renderHook } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { ProfileConflictError } from '../agentsApi';
import { AGENT_INSTRUCTIONS_MAX, AGENT_TITLE_MAX } from './profileDraft';
import { useProfileEditor } from './useProfileEditor';

const ATLAS: Agent = {
  id: 'A1',
  handle: 'atlas',
  status: 'active',
  title: 'Architect',
  description: 'Designs things',
  instructions: 'Be brief.',
  version: 2,
};
const BOLT: Agent = { ...ATLAS, id: 'A2', handle: 'bolt', title: 'Developer', description: '' };

function setup(agent: Agent = ATLAS) {
  const updateAgentProfile = jest.fn();
  const onSaved = jest.fn();
  const onUnauthorized = jest.fn();
  const api = { updateAgentProfile };
  const view = renderHook(
    ({ agent: current }: { agent: Agent }) =>
      useProfileEditor({ agent: current, api, onSaved, onUnauthorized }),
    { initialProps: { agent } },
  );
  return { ...view, updateAgentProfile, onSaved, onUnauthorized };
}

describe('useProfileEditor', () => {
  it('is clean until a field differs, and saves nothing for a clean draft', () => {
    const { result, updateAgentProfile } = setup();
    act(() => result.current.start());
    expect(result.current.editing).toBe(true);
    expect(result.current.dirty).toBe(false);
    expect(result.current.canSave).toBe(false);
    act(() => result.current.save());
    expect(updateAgentProfile).not.toHaveBeenCalled();
    act(() => result.current.setField('title', 'Architect lead'));
    expect(result.current.dirty).toBe(true);
    expect(result.current.canSave).toBe(true);
  });

  it('trims the title and sends only the changed fields with the version', async () => {
    const { result, updateAgentProfile, onSaved } = setup();
    const saved = { ...ATLAS, title: 'Release captain', version: 3 };
    updateAgentProfile.mockResolvedValue(saved);
    act(() => result.current.start());
    act(() => result.current.setField('title', '  Release captain  '));
    await act(async () => result.current.save());
    expect(updateAgentProfile).toHaveBeenCalledWith('A1', 2, { title: 'Release captain' });
    expect(onSaved).toHaveBeenCalledWith(saved);
    expect(result.current.editing).toBe(false);
    expect(result.current.justSaved).toBe(true);
    expect(result.current.agent.title).toBe('Release captain');
  });

  it('treats a title that only differs by whitespace as unchanged', () => {
    const { result } = setup();
    act(() => result.current.start());
    act(() => result.current.setField('title', ' Architect '));
    expect(result.current.dirty).toBe(false);
  });

  it('clears the description by sending an empty string', async () => {
    const { result, updateAgentProfile } = setup();
    updateAgentProfile.mockResolvedValue({ ...ATLAS, description: '', version: 3 });
    act(() => result.current.start());
    act(() => result.current.setField('description', ''));
    expect(result.current.errors).toEqual({});
    await act(async () => result.current.save());
    expect(updateAgentProfile).toHaveBeenCalledWith('A1', 2, { description: '' });
  });

  it('blocks an empty title and empty instructions with messages', () => {
    const { result } = setup();
    act(() => result.current.start());
    act(() => result.current.setField('title', '   '));
    act(() => result.current.setField('instructions', ''));
    expect(result.current.errors).toEqual({
      title: 'Title is required',
      instructions: "Instructions can't be empty",
    });
    expect(result.current.canSave).toBe(false);
  });

  it('blocks a title and instructions over the limits', () => {
    const { result } = setup();
    act(() => result.current.start());
    act(() => result.current.setField('title', 'x'.repeat(AGENT_TITLE_MAX + 1)));
    act(() => result.current.setField('instructions', 'y'.repeat(AGENT_INSTRUCTIONS_MAX + 1)));
    expect(result.current.errors.title).toMatch(/at most 80/);
    expect(result.current.errors.instructions).toMatch(/at most 32,768/);
    act(() => result.current.setField('instructions', 'y'.repeat(AGENT_INSTRUCTIONS_MAX)));
    act(() => result.current.setField('title', 'x'.repeat(AGENT_TITLE_MAX)));
    expect(result.current.errors).toEqual({});
    expect(result.current.canSave).toBe(true);
  });

  it('does not validate or send instructions an older backend does not provide', async () => {
    const legacy: Agent = { ...ATLAS };
    delete legacy.instructions;
    const { result, updateAgentProfile } = setup(legacy);
    updateAgentProfile.mockResolvedValue({ ...legacy, title: 'Lead', version: 3 });
    expect(result.current.withInstructions).toBe(false);
    act(() => result.current.start());
    act(() => result.current.setField('title', 'Lead'));
    expect(result.current.errors).toEqual({});
    await act(async () => result.current.save());
    expect(updateAgentProfile).toHaveBeenCalledWith('A1', 2, { title: 'Lead' });
  });

  it('on a 409 keeps the draft, rebases on the returned agent and saves with its version', async () => {
    const { result, updateAgentProfile, onSaved } = setup();
    const current = { ...ATLAS, description: 'Changed elsewhere', version: 5 };
    updateAgentProfile.mockRejectedValueOnce(new ProfileConflictError(current));
    act(() => result.current.start());
    act(() => result.current.setField('instructions', 'Answer in German.'));
    await act(async () => result.current.save());
    expect(result.current.notice).toBe('conflict');
    expect(result.current.editing).toBe(true);
    expect(result.current.draft.instructions).toBe('Answer in German.');
    expect(result.current.draft.description).toBe('Changed elsewhere');
    expect(result.current.agent).toMatchObject({ version: 5, description: 'Changed elsewhere' });
    expect(result.current.canSave).toBe(true);
    expect(onSaved).toHaveBeenCalledWith(current);
    updateAgentProfile.mockResolvedValueOnce({
      ...current,
      instructions: 'Answer in German.',
      version: 6,
    });
    await act(async () => result.current.save());
    expect(updateAgentProfile).toHaveBeenLastCalledWith('A1', 5, {
      instructions: 'Answer in German.',
    });
    expect(result.current.editing).toBe(false);
  });

  it('keeps the draft and offers a retry after a failure, and reports an expired token', async () => {
    const { result, updateAgentProfile, onUnauthorized } = setup();
    updateAgentProfile.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    act(() => result.current.start());
    act(() => result.current.setField('title', 'Lead'));
    await act(async () => result.current.save());
    expect(result.current.notice).toBe('failed');
    expect(result.current.draft.title).toBe('Lead');
    expect(result.current.canSave).toBe(true);
    updateAgentProfile.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    await act(async () => result.current.save());
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    act(() => result.current.setField('title', 'Lead 2'));
    expect(result.current.notice).toBe(null);
  });

  it('cancel discards the draft', () => {
    const { result } = setup();
    act(() => result.current.start());
    act(() => result.current.setField('title', 'Lead'));
    act(() => result.current.cancel());
    expect(result.current.editing).toBe(false);
    act(() => result.current.start());
    expect(result.current.draft.title).toBe('Architect');
  });

  it('keeps a dirty draft per agent across an agent switch', () => {
    const { result, rerender } = setup();
    act(() => result.current.start());
    act(() => result.current.setField('instructions', 'Answer in German.'));
    rerender({ agent: BOLT });
    expect(result.current.editing).toBe(false);
    expect(result.current.hasUnsaved).toBe(false);
    expect(result.current.draft.title).toBe('Developer');
    rerender({ agent: ATLAS });
    expect(result.current.editing).toBe(false);
    expect(result.current.hasUnsaved).toBe(true);
    act(() => result.current.start());
    expect(result.current.draft.instructions).toBe('Answer in German.');
    expect(result.current.dirty).toBe(true);
  });

  it('reseeds a clean draft from a newer agent version when editing starts again', () => {
    const { result, rerender } = setup();
    act(() => result.current.start());
    rerender({ agent: { ...ATLAS, version: 4, description: 'New' } });
    act(() => result.current.cancel());
    act(() => result.current.start());
    expect(result.current.draft.description).toBe('New');
    expect(result.current.agent.version).toBe(4);
  });
});
