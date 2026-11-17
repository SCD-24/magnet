import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import type { AgentSkillItem } from '../skills/skillsApi';
import { AgentSkillsSection } from './AgentSkillsSection';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const RESEARCH: AgentSkillItem = {
  key: 'web-research',
  name: 'web-research',
  description: 'Research a question on the web and answer with cited sources.',
  enabled: true,
};
const NOTES: AgentSkillItem = {
  key: 'release-notes',
  name: 'Release notes',
  description: 'Write the release notes.',
  enabled: false,
};

function renderSection(skills: AgentSkillItem[] = [RESEARCH, NOTES], loadError?: Error) {
  const api = {
    listAgentSkills: loadError
      ? jest.fn().mockRejectedValueOnce(loadError)
      : jest.fn().mockResolvedValue(skills),
    setAgentSkill: jest.fn(),
    getAgentTools: jest.fn().mockResolvedValue({
      version: 3,
      tools: [
        { tool_id: 'skills', version: 1, actions: ['read'], name: 'skills', description: '' },
      ],
    }),
    putAgentTools: jest.fn().mockResolvedValue({ changed: true, version: 4 }),
  };
  const onUnauthorized = jest.fn();
  render(<AgentSkillsSection api={api} agent={ATLAS} onUnauthorized={onUnauthorized} />);
  return { api, onUnauthorized };
}

const section = (): HTMLElement => screen.getByRole('region', { name: 'Skills for @atlas' });

describe('AgentSkillsSection', () => {
  it('lists every skill with a labelled switch showing whether it is on', async () => {
    const { api } = renderSection();
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    expect(api.listAgentSkills).toHaveBeenCalledWith('A1');
    expect(research).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('switch', { name: 'Use Release notes' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(section()).getByText(RESEARCH.description)).toBeVisible();
  });

  it('renders the propose switch above the skill list and saves it for the agent', async () => {
    const { api } = renderSection();
    const propose = await screen.findByRole('switch', { name: 'This agent may propose skills' });
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    expect(
      propose.compareDocumentPosition(research) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(api.getAgentTools).toHaveBeenCalledWith('A1');
    await act(async () => fireEvent.click(propose));
    expect(api.putAgentTools).toHaveBeenCalledWith(
      'A1',
      [{ tool_id: 'skills', version: 1, actions: ['read', 'propose'] }],
      3,
      true,
    );
  });

  it('switches a skill off for the agent and announces it, keeping focus', async () => {
    const { api } = renderSection();
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    api.setAgentSkill.mockResolvedValue({ ...RESEARCH, enabled: false });
    research.focus();
    await act(async () => fireEvent.click(research));
    expect(api.setAgentSkill).toHaveBeenCalledWith('A1', 'web-research', false);
    expect(research).toHaveAttribute('aria-checked', 'false');
    expect(research).toHaveFocus();
    expect(within(section()).getByRole('status')).toHaveTextContent(
      'web-research is off for @atlas.',
    );
  });

  it('reverts the switch and alerts when saving fails', async () => {
    const { api } = renderSection();
    const notes = await screen.findByRole('switch', { name: 'Use Release notes' });
    api.setAgentSkill.mockRejectedValue(new ApiError(500, 'unknown'));
    await act(async () => fireEvent.click(notes));
    expect(notes).toHaveAttribute('aria-checked', 'false');
    expect(within(section()).getByRole('alert')).toHaveTextContent(
      'Could not change Release notes. Try again.',
    );
  });

  it('marks a skill an agent setup switched as from setup', async () => {
    renderSection([
      { ...RESEARCH, source: 'setup' },
      { ...NOTES, source: 'user' },
    ]);
    await screen.findByRole('switch', { name: 'Use web-research' });
    expect(within(section()).getAllByText('from setup')).toHaveLength(1);
  });

  it('drops the setup mark once the user switches the skill', async () => {
    const { api } = renderSection([{ ...RESEARCH, source: 'setup' }]);
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    api.setAgentSkill.mockResolvedValue({ ...RESEARCH, enabled: false, source: 'user' });
    await act(async () => fireEvent.click(research));
    expect(within(section()).queryByText('from setup')).toBeNull();
  });

  it('disables the switch of an off skill that needs tool actions the agent is not granted', async () => {
    const { api } = renderSection([
      { ...NOTES, missing: ['files:write', 'web_fetch:fetch'] },
      RESEARCH,
    ]);
    const notes = await screen.findByRole('switch', { name: 'Use Release notes' });
    expect(notes).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Use web-research' })).toBeEnabled();
    expect(
      within(section()).getByText(
        'Needs tool actions this agent is not granted: files:write, web_fetch:fetch',
      ),
    ).toBeVisible();
    fireEvent.click(notes);
    expect(api.setAgentSkill).not.toHaveBeenCalled();
  });

  it('lets a skill that is on but misses tool actions be switched off', async () => {
    const { api } = renderSection([{ ...RESEARCH, missing: ['files:write'] }]);
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    expect(research).toBeEnabled();
    api.setAgentSkill.mockResolvedValue({ ...RESEARCH, enabled: false });
    await act(async () => fireEvent.click(research));
    expect(api.setAgentSkill).toHaveBeenCalledWith('A1', 'web-research', false);
    expect(research).toHaveAttribute('aria-checked', 'false');
  });

  it('shows an error with retry when loading fails', async () => {
    const { api } = renderSection([], new ApiError(500, 'unknown'));
    expect(await within(section()).findByText('Could not load the skills.')).toBeVisible();
    api.listAgentSkills.mockResolvedValue([RESEARCH]);
    fireEvent.click(within(section()).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('switch', { name: 'Use web-research' })).toBeVisible();
  });
});
