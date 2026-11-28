import { BUILTIN_SKILLS } from '@magnet/api-contract/skills';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../App';
import { ApiError, type Agent } from '../api';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import { SkillsPage } from './SkillsPage';
import type { SkillItem, SkillReachApi, SkillsApi } from './skillsApi';

const BUILTINS: SkillItem[] = BUILTIN_SKILLS.map((s) => ({
  ...s,
  builtin: true,
  customized: false,
}));
const [INSTALL, , RESEARCH] = BUILTINS as [SkillItem, SkillItem, SkillItem, SkillItem, SkillItem];
const CUSTOM_RESEARCH: SkillItem = { ...RESEARCH, customized: true, name: 'deep-research' };
const NOTES: SkillItem = {
  key: 'release-notes',
  builtin: false,
  customized: false,
  name: 'Release notes',
  description: 'Write the release notes.',
  instructions: 'List every change.',
};
const ATLAS: Agent = { id: 'A1', handle: '@atlas', status: 'active' };
const INTRO =
  'A skill reaches all your agents unless it is limited to one; switch a skill off for one agent in that agent settings.';
const SCOPED_NOTES: SkillItem = { ...NOTES, scope_agent_id: 'A1', scope_agent_name: 'Atlas' };
const RESET_TEXT =
  'Restore the built-in skills to their defaults? Your own skills are not changed.';
const NO_TOOL = /None of your agents has the Skills tool/;
const SKILLS_GRANT = { tool_id: 'skills', version: 1, actions: ['read'] };

function makeSkills(skills: SkillItem[] = [...BUILTINS, NOTES]) {
  return {
    listSkills: jest.fn().mockResolvedValue(skills),
    createSkill: jest.fn(),
    updateSkill: jest.fn(),
    deleteSkill: jest.fn().mockResolvedValue(undefined),
    resetDefaults: jest.fn().mockResolvedValue(undefined),
  } satisfies Record<keyof SkillsApi, jest.Mock>;
}

function renderPage(skills = makeSkills(), tools: unknown[] = [SKILLS_GRANT]) {
  const props = {
    agentTools: { getAgentTools: jest.fn().mockResolvedValue({ version: 1, tools }) },
    onUnauthorized: jest.fn(),
    onOpenTools: jest.fn(),
  };
  render(<SkillsPage api={skills} agents={[ATLAS]} {...props} />);
  return { skills, ...props };
}

const region = (name: RegExp): HTMLElement => screen.getByRole('region', { name });
const card = (name: RegExp): Promise<HTMLElement> => screen.findByRole('region', { name });
const dialog = (name: string): HTMLElement => screen.getByRole('dialog', { name });
const click = (el: HTMLElement) => act(async () => fireEvent.click(el));

describe('SkillsPage', () => {
  it('lists built-in then own skills with their badges and actions, and focuses the title', async () => {
    renderPage(makeSkills([INSTALL, CUSTOM_RESEARCH, NOTES]));
    const research = await card(/^deep-research/);
    expect(screen.getByRole('heading', { name: 'Skills', level: 1 })).toHaveFocus();
    expect(screen.getByText('Instructions agents load when a task needs them.')).toBeVisible();
    expect(screen.getByText(INTRO)).toBeInTheDocument();
    expect(within(research).getByText('Built-in')).toBeVisible();
    expect(within(research).getByText('Customized')).toBeVisible();
    expect(within(research).getByRole('button', { name: 'Reset to default' })).toBeVisible();
    const install = region(/^install-non-debian-app/);
    expect(within(install).queryByText('Customized')).toBeNull();
    expect(within(install).queryByRole('button', { name: 'Reset to default' })).toBeNull();
    const notes = within(screen.getByRole('region', { name: 'Your skills' }));
    expect(notes.getByText('Write the release notes.')).toBeVisible();
    expect(notes.getByRole('button', { name: 'Delete' })).toBeVisible();
    expect(notes.queryByText('Built-in')).toBeNull();
  });

  it('edits a built-in skill in the labelled editor and marks it customized', async () => {
    const { skills } = renderPage();
    skills.updateSkill.mockResolvedValue(CUSTOM_RESEARCH);
    fireEvent.click(within(await card(/^web-research/)).getByRole('button', { name: 'Edit' }));
    const editor = dialog('Edit web-research');
    const name = within(editor).getByLabelText('Name');
    expect(name).toHaveFocus();
    expect(name).toHaveAccessibleDescription(/of 64 characters/);
    expect(within(editor).getByLabelText('Description')).toHaveAccessibleDescription(/of 500/);
    expect(within(editor).getByLabelText('Instructions')).toHaveValue(RESEARCH.instructions);
    fireEvent.change(name, { target: { value: 'deep-research' } });
    await click(within(editor).getByRole('button', { name: 'Save' }));
    expect(skills.updateSkill).toHaveBeenCalledWith('web-research', {
      name: 'deep-research',
      description: RESEARCH.description,
      instructions: RESEARCH.instructions,
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(region(/^deep-research/)).getByText('Customized')).toBeVisible();
    expect(screen.getByText('deep-research was saved.')).toHaveAttribute('role', 'status');
  });

  it('adds a skill, saying when the name is taken', async () => {
    const { skills } = renderPage(makeSkills(BUILTINS));
    skills.createSkill
      .mockRejectedValueOnce(new ApiError(409, 'conflict', 'skill_name_taken'))
      .mockResolvedValueOnce(NOTES);
    await card(/^web-research/);
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }));
    const editor = dialog('Add skill');
    const save = within(editor).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    for (const [label, value] of [
      ['Name', NOTES.name],
      ['Description', NOTES.description],
      ['Instructions', NOTES.instructions],
    ]) {
      fireEvent.change(within(editor).getByLabelText(label as string), { target: { value } });
    }
    await click(save);
    expect(within(editor).getByRole('alert')).toHaveTextContent('already have a skill named');
    await click(save);
    expect(skills.createSkill).toHaveBeenLastCalledWith({
      name: NOTES.name,
      description: NOTES.description,
      instructions: NOTES.instructions,
    });
    expect(region(/^Release notes/)).toBeVisible();
  });

  it('keeps Save off for a name without a letter or digit', async () => {
    renderPage();
    await card(/^web-research/);
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }));
    const editor = dialog('Add skill');
    fireEvent.change(within(editor).getByLabelText('Name'), { target: { value: '!!!' } });
    fireEvent.change(within(editor).getByLabelText('Description'), { target: { value: 'd' } });
    fireEvent.change(within(editor).getByLabelText('Instructions'), { target: { value: 'i' } });
    expect(within(editor).getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('resets a customized built-in skill after confirmation', async () => {
    const { skills } = renderPage(makeSkills([CUSTOM_RESEARCH]));
    fireEvent.click(
      within(await card(/^deep-research/)).getByRole('button', { name: 'Reset to default' }),
    );
    skills.listSkills.mockResolvedValue([RESEARCH]);
    const confirm = dialog('Reset to default');
    expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await click(within(confirm).getByRole('button', { name: 'Reset to default' }));
    expect(skills.deleteSkill).toHaveBeenCalledWith('web-research');
    expect(await card(/^web-research/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Skills', level: 1 })).toHaveFocus();
  });

  it('deletes one of your skills after confirmation', async () => {
    const { skills } = renderPage(makeSkills([NOTES]));
    fireEvent.click(within(await card(/^Release notes/)).getByRole('button', { name: 'Delete' }));
    skills.listSkills.mockResolvedValue([]);
    await click(within(dialog('Delete skill')).getByRole('button', { name: 'Delete' }));
    expect(skills.deleteSkill).toHaveBeenCalledWith(NOTES.key);
    expect(screen.queryByRole('region', { name: /^Release notes/ })).toBeNull();
    expect(screen.getByText('Release notes was deleted.')).toBeVisible();
  });

  it('resets defaults after the exact confirmation and keeps your skills', async () => {
    const { skills } = renderPage(makeSkills([CUSTOM_RESEARCH, NOTES]));
    await card(/^deep-research/);
    expect(screen.queryByRole('button', { name: 'Reset defaults' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More skill actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reset defaults' }));
    const confirm = dialog('Reset defaults');
    expect(within(confirm).getByText(RESET_TEXT)).toBeVisible();
    skills.listSkills.mockResolvedValue([RESEARCH, NOTES]);
    await click(within(confirm).getByRole('button', { name: 'Reset defaults' }));
    expect(skills.resetDefaults).toHaveBeenCalledTimes(1);
    expect(await card(/^web-research/)).toBeVisible();
    expect(region(/^Release notes/)).toBeVisible();
  });

  it('filters the list with toggle chips', async () => {
    renderPage(makeSkills([INSTALL, SCOPED_NOTES, { ...NOTES, key: 'plain', name: 'Plain' }]));
    await card(/^Release notes/);
    const chip = (name: string) => screen.getByRole('button', { name });
    expect(chip('All')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(chip('Built-in'));
    expect(chip('Built-in')).toHaveAttribute('aria-pressed', 'true');
    expect(chip('All')).toHaveAttribute('aria-pressed', 'false');
    expect(region(/^install-non-debian-app/)).toBeVisible();
    expect(screen.queryByRole('region', { name: /^Plain/ })).toBeNull();
    fireEvent.click(chip('Yours'));
    expect(region(/^Plain/)).toBeVisible();
    expect(screen.queryByRole('region', { name: /^install-non-debian-app/ })).toBeNull();
    fireEvent.click(chip('Limited to one agent'));
    expect(region(/^Release notes/)).toBeVisible();
    expect(screen.queryByRole('region', { name: /^Plain/ })).toBeNull();
  });

  it('makes a scoped skill available to all agents only after confirmation', async () => {
    const widen = jest.fn().mockResolvedValue(undefined);
    const skills = { ...makeSkills([SCOPED_NOTES]), widen } satisfies Record<
      keyof SkillsApi | keyof SkillReachApi,
      jest.Mock
    >;
    renderPage(skills);
    const open = async () =>
      click(
        within(await card(/^Release notes/)).getByRole('button', {
          name: 'Make available to all agents',
        }),
      );
    await open();
    await click(
      within(dialog('Make available to all agents')).getByRole('button', { name: 'Cancel' }),
    );
    expect(widen).not.toHaveBeenCalled();
    await open();
    skills.listSkills.mockResolvedValue([NOTES]);
    await click(
      within(dialog('Make available to all agents')).getByRole('button', {
        name: 'Make available',
      }),
    );
    expect(widen).toHaveBeenCalledTimes(1);
    expect(widen).toHaveBeenCalledWith(NOTES.key);
    expect(screen.getByText('Release notes is now available to all agents.')).toBeVisible();
  });

  it('links to the Tools page when no agent has the Skills tool', async () => {
    const { onOpenTools, agentTools } = renderPage(makeSkills(), []);
    const note = await screen.findByText(NO_TOOL);
    expect(agentTools.getAgentTools).toHaveBeenCalledWith('A1');
    fireEvent.click(within(note).getByRole('link', { name: 'Open Tools' }));
    expect(onOpenTools).toHaveBeenCalledTimes(1);
  });

  it('shows no Tools note when an agent has the Skills tool', async () => {
    renderPage();
    await card(/^web-research/);
    expect(screen.queryByText(NO_TOOL)).toBeNull();
  });

  it('shows an error with retry when loading fails', async () => {
    const skills = makeSkills();
    skills.listSkills.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    renderPage(skills);
    expect(await screen.findByText('Could not load the skills.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await card(/^web-research/)).toBeVisible();
  });
});

describe('Skills page in the app', () => {
  afterEach(() => window.history.pushState({}, '', '/'));

  it('opens from the Settings page link and goes back', async () => {
    render(
      <App
        auth={makeAuth()}
        api={makeApi([ATLAS]) as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        system={{ getGuidance: jest.fn() } as never}
        agentTemplates={{ listTemplates: jest.fn().mockResolvedValue([]) } as never}
        tools={{ listTools: jest.fn().mockResolvedValue([]) } as never}
        skills={makeSkills()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual(['Settings', 'Sign out']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Skills',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Skills', level: 1 })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings/skills');
    expect(await screen.findByText(NO_TOOL)).toBeVisible();
    fireEvent.click(screen.getByRole('link', { name: 'Open Tools' }));
    expect(await screen.findByRole('heading', { name: 'Tools', level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Skills', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/settings/tools');
  });

  it('goes back to the chat', async () => {
    window.history.pushState({}, '', '/settings/skills');
    render(
      <App
        auth={makeAuth()}
        api={makeApi([ATLAS]) as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        skills={makeSkills()}
      />,
    );
    await card(/^web-research/);
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Skills', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });
});
