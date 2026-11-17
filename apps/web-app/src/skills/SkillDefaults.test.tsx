import { BUILTIN_SKILLS } from '@magnet/api-contract/skills';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { SkillsPage } from './SkillsPage';
import type { SkillDefaultsApi, SkillItem, SkillsApi } from './skillsApi';

const { key, name, description, instructions } = BUILTIN_SKILLS[2]!;
const RESEARCH: SkillItem = {
  ...{ key, name, description, instructions },
  builtin: true,
  customized: false,
  defaultEnabled: true,
};
const NOTES: SkillItem = {
  key: 'release-notes',
  builtin: false,
  customized: false,
  name: 'Release notes',
  description: 'Write the release notes.',
  instructions: 'List every change.',
  defaultEnabled: true,
};
const ATLAS: Agent = { id: 'A1', handle: '@atlas', status: 'active' };
const LABEL = 'On for new agents';
const RESET = "Use the skill's own default";

function makeApi(skills: SkillItem[]) {
  return {
    listSkills: jest.fn().mockResolvedValue(skills),
    createSkill: jest.fn(),
    updateSkill: jest.fn(),
    deleteSkill: jest.fn(),
    resetDefaults: jest.fn(),
    setDefault: jest.fn(),
    clearDefault: jest.fn().mockResolvedValue(undefined),
  } satisfies Record<keyof (SkillsApi & SkillDefaultsApi), jest.Mock>;
}

function renderPage(api: SkillsApi & Partial<SkillDefaultsApi>) {
  const getAgentTools = jest.fn().mockResolvedValue({ version: 1, tools: [] });
  render(
    <SkillsPage
      api={api}
      agentTools={{ getAgentTools }}
      agents={[ATLAS]}
      onUnauthorized={jest.fn()}
    />,
  );
}

const card = (name: RegExp): Promise<HTMLElement> => screen.findByRole('region', { name });
const click = (el: HTMLElement) => act(async () => fireEvent.click(el));

describe('SkillsPage defaults', () => {
  it('has no default switch when the client lacks the default calls', async () => {
    const api: Partial<ReturnType<typeof makeApi>> = makeApi([RESEARCH]);
    delete api.setDefault;
    delete api.clearDefault;
    renderPage(api as SkillsApi);
    const research = await card(/^web-research/);
    expect(within(research).queryByRole('switch', { name: LABEL })).toBeNull();
  });

  it('switches a built-in skill off for new agents and offers its own default back', async () => {
    const api = makeApi([RESEARCH, NOTES]);
    api.setDefault.mockResolvedValue({ ...RESEARCH, defaultEnabled: false });
    renderPage(api);
    const research = await card(/^web-research/);
    const toggle = within(research).getByRole('switch', { name: LABEL });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(within(research).queryByRole('button', { name: RESET })).toBeNull();
    await click(toggle);
    expect(api.setDefault).toHaveBeenCalledWith('web-research', false);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(within(research).getByRole('button', { name: RESET })).toBeVisible();
    expect(screen.getByText('web-research is off for new agents.')).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('clears the default of a custom skill and reloads the list', async () => {
    const api = makeApi([RESEARCH, { ...NOTES, defaultEnabled: false }]);
    renderPage(api);
    const notes = await card(/^Release notes/);
    expect(within(notes).getByRole('switch', { name: LABEL })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    api.listSkills.mockResolvedValue([RESEARCH, NOTES]);
    await click(within(notes).getByRole('button', { name: RESET }));
    expect(api.clearDefault).toHaveBeenCalledWith('release-notes');
    expect(api.listSkills).toHaveBeenCalledTimes(2);
    expect(within(notes).getByRole('switch', { name: LABEL })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(within(notes).queryByRole('button', { name: RESET })).toBeNull();
    expect(screen.getByText('Release notes is back to its own default.')).toBeVisible();
  });

  it('keeps the switch and reports a failed change in the status line', async () => {
    const api = makeApi([NOTES]);
    api.setDefault.mockRejectedValue(new ApiError(500, 'unknown'));
    renderPage(api);
    const toggle = within(await card(/^Release notes/)).getByRole('switch', { name: LABEL });
    await click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(
      screen.getByText('Could not change the default of Release notes. Try again.'),
    ).toBeVisible();
  });
});
