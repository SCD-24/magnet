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
  beforeEach(() => {
    window.localStorage.setItem('magnet.panel.open.skills', '1');
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  it('lists every skill with a labelled switch showing whether it is on', async () => {
    const { api } = renderSection();
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    expect(api.listAgentSkills).toHaveBeenCalledWith('A1');
    expect(research).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('switch', { name: 'Use Release notes' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(section()).getAllByText(RESEARCH.description)[0]).toBeVisible();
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

  it('lets an off skill that needs tool actions the agent is not granted be switched on', async () => {
    const missing = ['files:write', 'web_fetch:fetch'];
    const { api } = renderSection([{ ...NOTES, missing }, RESEARCH]);
    const notes = await screen.findByRole('switch', { name: 'Use Release notes' });
    expect(notes).toBeEnabled();
    expect(within(section()).getByText('Needs tools')).toBeVisible();
    expect(screen.getByRole('switch', { name: 'Use web-research' })).toBeEnabled();
    expect(within(section()).queryByText('Not working yet')).toBeNull();
    api.setAgentSkill.mockResolvedValue({ ...NOTES, enabled: true, missing });
    await act(async () => fireEvent.click(notes));
    expect(api.setAgentSkill).toHaveBeenCalledWith('A1', 'release-notes', true);
    expect(notes).toHaveAttribute('aria-checked', 'true');
    expect(within(section()).getByRole('status').textContent).toBe(
      'Release notes is on for @atlas, but it will not work until the agent has the tool actions it needs.',
    );
    expect(within(section()).getByText('Not working yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /details of Release notes/ }));
    expect(
      within(section()).getByText(
        'This agent lacks tool actions the skill needs: files:write, web_fetch:fetch. To add them, apply a setup that includes them in the Setup section above.',
      ),
    ).toBeVisible();
  });

  it('lets a skill that is on but misses tool actions be switched off', async () => {
    const { api } = renderSection([{ ...RESEARCH, missing: ['files:write'] }]);
    const research = await screen.findByRole('switch', { name: 'Use web-research' });
    expect(research).toBeEnabled();
    expect(within(section()).getByText('Not working yet')).toBeInTheDocument();
    api.setAgentSkill.mockResolvedValue({ ...RESEARCH, enabled: false });
    await act(async () => fireEvent.click(research));
    expect(api.setAgentSkill).toHaveBeenCalledWith('A1', 'web-research', false);
    expect(research).toHaveAttribute('aria-checked', 'false');
    expect(within(section()).queryByText('Not working yet')).toBeNull();
    expect(within(section()).getByRole('status').textContent).toBe(
      'web-research is off for @atlas.',
    );
  });

  it('announces a skill without missing tool actions as plainly on', async () => {
    const { api } = renderSection();
    const notes = await screen.findByRole('switch', { name: 'Use Release notes' });
    api.setAgentSkill.mockResolvedValue({ ...NOTES, enabled: true });
    await act(async () => fireEvent.click(notes));
    expect(within(section()).getByRole('status').textContent).toBe(
      'Release notes is on for @atlas.',
    );
  });

  it('explains the Needs tools badge in the section intro', async () => {
    renderSection();
    await screen.findByRole('switch', { name: 'Use web-research' });
    expect(
      within(section()).getByText(
        'Switch a skill on to let this agent load it, or off to keep the agent from loading it. A skill marked Needs tools is not loaded until the agent has the tool actions it needs.',
      ),
    ).toBeInTheDocument();
  });

  it('shows an error with retry when loading fails', async () => {
    const { api } = renderSection([], new ApiError(500, 'unknown'));
    expect(await within(section()).findByText('Could not load the skills.')).toBeVisible();
    api.listAgentSkills.mockResolvedValue([RESEARCH]);
    fireEvent.click(within(section()).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('switch', { name: 'Use web-research' })).toBeVisible();
  });

  const many = (n: number): AgentSkillItem[] =>
    Array.from({ length: n }, (_, i) => ({
      key: 'skill-' + String(i),
      name: 'skill-' + String(i),
      description: 'Does thing ' + String(i) + '.',
      enabled: i % 2 === 0,
      ...(i === 3 ? { missing: ['files:write'] } : {}),
    }));

  it('names two skills that need tools in the closed summary', async () => {
    window.localStorage.clear();
    const skills = [
      { ...RESEARCH, missing: ['files:write'] },
      { ...NOTES, missing: ['plan:read'] },
    ];
    renderSection(skills);
    expect(
      await screen.findByRole('button', { name: 'Skills: 1 on, 1 off, 2 need tools' }),
    ).toBeInTheDocument();
  });

  it('starts closed with counts of skills on, off and needing tools', async () => {
    window.localStorage.clear();
    renderSection(many(8));
    const toggle = await screen.findByRole('button', {
      name: 'Skills: 4 on, 4 off, 1 needs tools',
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('switch', { name: 'Use skill-0' })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole('switch', { name: 'Use skill-0' })).toBeVisible();
  });

  it('shows the first 6 skills, then all of them with Show all', async () => {
    renderSection(many(8));
    await screen.findByRole('switch', { name: 'Use skill-0' });
    expect(screen.queryByRole('switch', { name: 'Use skill-6' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 8' }));
    expect(screen.getByRole('switch', { name: 'Use skill-7' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Show all/ })).toBeNull();
  });

  it('searches every skill, not only the shown ones, and clears with Escape', async () => {
    renderSection(many(8));
    await screen.findByRole('switch', { name: 'Use skill-0' });
    const search = screen.getByRole('searchbox', { name: 'Search skills' });
    fireEvent.change(search, { target: { value: 'thing 7' } });
    expect(screen.getAllByRole('switch', { name: /^Use skill/ })).toHaveLength(1);
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('No skills match "zzz".')).toBeVisible();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getAllByRole('switch', { name: /^Use skill/ })).toHaveLength(6);
  });

  it('marks a skill that needs tools and opens one detail row at a time', async () => {
    renderSection(many(4));
    await screen.findByRole('switch', { name: 'Use skill-0' });
    expect(screen.getByText('Needs tools')).toBeVisible();
    expect(screen.queryByText('Not working yet')).toBeNull();
    const one = screen.getByRole('button', { name: /details of skill-1/ });
    const three = screen.getByRole('button', { name: /details of skill-3/ });
    fireEvent.click(three);
    expect(three).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/files:write/)).toBeVisible();
    fireEvent.click(one);
    expect(three).toHaveAttribute('aria-expanded', 'false');
    expect(one).toHaveAttribute('aria-expanded', 'true');
  });

  it('says so when there are no skills', async () => {
    renderSection([]);
    expect(await screen.findByText(/No skills yet/)).toBeVisible();
  });
});
