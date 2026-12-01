import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { SetupSection } from './SetupSection';
import type { AgentSetupState, SetupItem, SetupPreview } from './setupsApi';
import { SETUP_CHANGED } from './useSetup';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const WRITER = 'custom-01arz3ndektsv4rrffq69g5fav';
const FILES_WRITE = { tool_id: 'files', actions: ['write'] };

const GENERAL_ITEM: SetupItem = {
  key: 'general',
  builtin: true,
  title: 'General',
  description: BUILTIN_SETUPS[0].description,
  tools: [],
  skills: [],
  subAgents: true,
  adds: [],
};
const WRITER_ITEM: SetupItem = {
  ...GENERAL_ITEM,
  key: WRITER,
  builtin: false,
  title: 'Writer',
  description: '',
  skills: ['release-notes'],
  subAgents: false,
  adds: [FILES_WRITE],
};
const GENERAL_STATE: AgentSetupState = {
  key: null,
  title: 'General',
  subAgents: true,
  added: [],
  pendingSkills: [],
  definitionVersion: 3,
};
const WRITER_STATE: AgentSetupState = {
  key: WRITER,
  title: 'Writer',
  subAgents: false,
  added: [FILES_WRITE],
  pendingSkills: [],
  definitionVersion: 4,
};
const PREVIEW: SetupPreview = {
  key: WRITER,
  adds: [FILES_WRITE],
  removes: [],
  skillsOn: ['release-notes'],
  skillsOff: [],
  subAgents: false,
  definitionVersion: 3,
};

interface Options {
  state?: AgentSetupState;
  stateError?: Error;
  listError?: Error;
}

async function renderSection({ state = GENERAL_STATE, stateError, listError }: Options = {}) {
  const api = {
    getAgentSetup: stateError
      ? jest.fn().mockRejectedValue(stateError)
      : jest.fn().mockResolvedValue(state),
    listSetups: listError
      ? jest.fn().mockRejectedValue(listError)
      : jest.fn().mockResolvedValue([GENERAL_ITEM, WRITER_ITEM]),
    previewSetup: jest.fn().mockResolvedValue(PREVIEW),
    applySetup: jest.fn().mockResolvedValue(WRITER_STATE),
    removeSetup: jest.fn().mockResolvedValue({ ...GENERAL_STATE, definitionVersion: 5 }),
    saveSetup: jest.fn(),
  };
  const onUnauthorized = jest.fn();
  const onChanged = jest.fn();
  await act(async () => {
    render(
      <SetupSection
        api={api}
        agent={ATLAS}
        onUnauthorized={onUnauthorized}
        onChanged={onChanged}
      />,
    );
  });
  return { api, onChanged };
}

const section = (): HTMLElement => screen.getByRole('region', { name: 'Setup for @atlas' });

async function pickWriter(): Promise<void> {
  const select = within(section()).getByRole('combobox', { name: 'Change setup' });
  await act(async () => fireEvent.change(select, { target: { value: WRITER } }));
}

async function click(name: string): Promise<void> {
  await act(async () => fireEvent.click(within(section()).getByRole('button', { name })));
}

describe('SetupSection', () => {
  it('shows the current setup and whether it uses sub-agents', async () => {
    const { api } = await renderSection();
    expect(api.getAgentSetup).toHaveBeenCalledWith('A1');
    expect(section()).toHaveTextContent('Current setup: General. It may use sub-agents.');
    expect(within(section()).queryByRole('button', { name: 'Remove setup' })).toBeNull();
  });

  it('previews what a picked setup turns on before applying it', async () => {
    const { api } = await renderSection();
    await pickWriter();
    expect(api.previewSetup).toHaveBeenCalledWith('A1', WRITER);
    expect(section()).toHaveTextContent('Turns on:');
    expect(within(section()).getByText('files: write')).toBeVisible();
    expect(within(section()).getByText('Skill: release-notes')).toBeVisible();
    expect(section()).toHaveTextContent('It does not use sub-agents.');
    expect(api.applySetup).not.toHaveBeenCalled();
  });

  it('applies the picked setup at the shown definition version', async () => {
    const { api, onChanged } = await renderSection();
    await pickWriter();
    await click('Apply');
    expect(api.applySetup).toHaveBeenCalledWith('A1', WRITER, 3);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(section()).toHaveTextContent('Current setup: Writer.');
    expect(within(section()).getByRole('status')).toHaveTextContent(
      "Writer is now this agent's setup.",
    );
    expect(within(section()).queryByRole('button', { name: 'Apply' })).toBeNull();
  });

  it('removes the applied setup', async () => {
    const { api, onChanged } = await renderSection({ state: WRITER_STATE });
    await click('Remove setup');
    expect(api.removeSetup).toHaveBeenCalledWith('A1', 4);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(section()).toHaveTextContent('Current setup: General.');
  });

  it('saves the agent as a new setup and lists it', async () => {
    const { api } = await renderSection();
    api.saveSetup.mockResolvedValue({
      ...WRITER_ITEM,
      key: 'custom-01arz3ndektsv4rrffq69g5faw',
      title: 'Mine',
    });
    await click('Save as setup');
    fireEvent.change(within(section()).getByLabelText('Title'), { target: { value: ' Mine ' } });
    await click('Save');
    expect(api.saveSetup).toHaveBeenCalledWith({ title: 'Mine', description: '', fromAgent: 'A1' });
    expect(within(section()).getByRole('status')).toHaveTextContent('Mine was saved as a setup.');
    expect(within(section()).getByRole('option', { name: 'Mine' })).toBeInTheDocument();
  });

  it('reloads the setup and says the agent changed on a 409', async () => {
    const { api, onChanged } = await renderSection();
    const conflict = { code: 'version_conflict', message: 'the agent changed' };
    api.applySetup.mockRejectedValue(new ApiError(409, 'conflict', conflict.code, conflict));
    api.getAgentSetup.mockResolvedValue({ ...GENERAL_STATE, definitionVersion: 6 });
    await pickWriter();
    await click('Apply');
    expect(api.getAgentSetup).toHaveBeenCalledTimes(2);
    expect(within(section()).getByRole('alert')).toHaveTextContent(SETUP_CHANGED);
    expect(onChanged).not.toHaveBeenCalled();
    await pickWriter();
    await click('Apply');
    expect(api.applySetup).toHaveBeenLastCalledWith('A1', WRITER, 6);
  });

  it('says the agent would have too many tool actions, without reloading', async () => {
    const { api, onChanged } = await renderSection();
    api.applySetup.mockRejectedValue(
      new ApiError(400, 'validation', 'too_many_actions', { message: 'server text' }),
    );
    await pickWriter();
    await click('Apply');
    expect(within(section()).getByRole('alert').textContent).toBe(
      'This would give the agent more than 120 tool actions. Turn off tools it does not need or remove a setup first.',
    );
    expect(api.getAgentSetup).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('keeps the general text for another refused apply', async () => {
    const { api } = await renderSection();
    api.applySetup.mockRejectedValue(new ApiError(400, 'validation', 'bad_request'));
    await pickWriter();
    await click('Apply');
    expect(within(section()).getByRole('alert')).toHaveTextContent(
      'Could not change the setup. Try again.',
    );
  });

  it.each([
    [502, 'setup_skills_failed', 'the setup was saved but its skills were not; apply it again'],
    [422, 'tool_not_approved', 'the tool files is not approved'],
  ])('reloads the setup and shows the message on a %i %s', async (status, code, message) => {
    const { api, onChanged } = await renderSection();
    api.applySetup.mockRejectedValue(new ApiError(status, 'unknown', code, { code, message }));
    await pickWriter();
    await click('Apply');
    expect(api.getAgentSetup).toHaveBeenCalledTimes(2);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(within(section()).getByRole('alert')).toHaveTextContent(message);
  });

  it('offers Re-apply while skills of the setup are not switched on yet', async () => {
    const pending = { ...WRITER_STATE, pendingSkills: ['release-notes'] };
    const { api } = await renderSection({ state: pending });
    expect(section()).toHaveTextContent('These skills are not switched on yet: release-notes.');
    await click('Re-apply');
    expect(api.applySetup).toHaveBeenCalledWith('A1', WRITER, 4);
  });

  it('offers to remove skills a former setup left on when no setup is recorded', async () => {
    const stale = { ...GENERAL_STATE, staleSkills: ['release-notes'] };
    const { api, onChanged } = await renderSection({ state: stale });
    expect(section()).toHaveTextContent('A former setup left these skills on: release-notes.');
    await click('Remove them');
    expect(api.removeSetup).toHaveBeenCalledWith('A1', 3);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('offers Re-apply to remove stale skills while the recorded setup is listed', async () => {
    const stale = { ...WRITER_STATE, staleSkills: ['old-skill'] };
    const { api } = await renderSection({ state: stale });
    expect(section()).toHaveTextContent('A former setup left these skills on: old-skill.');
    expect(within(section()).queryByRole('button', { name: 'Remove them' })).toBeNull();
    await click('Re-apply to remove them');
    expect(api.applySetup).toHaveBeenCalledWith('A1', WRITER, 4);
    expect(api.removeSetup).not.toHaveBeenCalled();
  });

  it('shows stale skills without a button when the recorded setup is not listed', async () => {
    const key = 'custom-01arz3ndektsv4rrffq69g5faw';
    await renderSection({ state: { ...WRITER_STATE, key, staleSkills: ['old-skill'] } });
    expect(section()).toHaveTextContent('A former setup left these skills on: old-skill.');
    expect(within(section()).queryByRole('button', { name: /remove them/i })).toBeNull();
  });

  it('shows no stale-skills line without staleSkills', async () => {
    await renderSection();
    expect(section()).not.toHaveTextContent('A former setup left');
    expect(within(section()).queryByRole('button', { name: 'Remove them' })).toBeNull();
  });

  it('renders nothing when the agent setup cannot be read', async () => {
    await renderSection({ stateError: new ApiError(500, 'unknown') });
    expect(screen.queryByRole('region', { name: 'Setup for @atlas' })).toBeNull();
  });

  it('shows no picker and no error when the setups cannot be listed', async () => {
    await renderSection({ listError: new ApiError(500, 'unknown') });
    expect(section()).toHaveTextContent('Current setup: General.');
    expect(within(section()).queryByRole('combobox')).toBeNull();
    expect(within(section()).queryByRole('alert')).toBeNull();
  });
});
