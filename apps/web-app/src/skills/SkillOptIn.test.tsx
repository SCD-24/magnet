import { BUILTIN_SKILLS } from '@magnet/api-contract/skills';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent } from '../api';
import { SkillsPage } from './SkillsPage';
import type { SkillDefaultsApi, SkillItem, SkillsApi } from './skillsApi';

const { key, name, description, instructions } = BUILTIN_SKILLS.find((skill) => skill.optIn)!;
const OPT_IN: SkillItem = {
  ...{ key, name, description, instructions },
  builtin: true,
  customized: false,
  defaultEnabled: false,
};
const ATLAS: Agent = { id: 'A1', handle: '@atlas', status: 'active' };
const LABEL = 'On by default';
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

const card = (): Promise<HTMLElement> => screen.findByRole('region', { name: new RegExp(name) });
const click = (el: HTMLElement) => act(async () => fireEvent.click(el));

describe('SkillsPage opt-in built-in skill', () => {
  it('starts off with no button, since off is its own default', async () => {
    renderPage(makeApi([OPT_IN]));
    const opt = await card();
    expect(within(opt).getByRole('switch', { name: LABEL })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(opt).queryByRole('button', { name: RESET })).toBeNull();
  });

  it('switches on and offers its own default back', async () => {
    const api = makeApi([OPT_IN]);
    api.setDefault.mockResolvedValue({ ...OPT_IN, defaultEnabled: true });
    renderPage(api);
    const opt = await card();
    const toggle = within(opt).getByRole('switch', { name: LABEL });
    await click(toggle);
    expect(api.setDefault).toHaveBeenCalledWith(key, true);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(within(opt).getByRole('button', { name: RESET })).toBeVisible();
  });

  it('returns to off when the skill own default is used again', async () => {
    const api = makeApi([{ ...OPT_IN, defaultEnabled: true }]);
    renderPage(api);
    const opt = await card();
    expect(within(opt).getByRole('switch', { name: LABEL })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    api.listSkills.mockResolvedValue([OPT_IN]);
    await click(within(opt).getByRole('button', { name: RESET }));
    expect(api.clearDefault).toHaveBeenCalledWith(key);
    expect(within(opt).getByRole('switch', { name: LABEL })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(opt).queryByRole('button', { name: RESET })).toBeNull();
  });

  it('is off when an older server sends no default', async () => {
    renderPage(makeApi([{ ...OPT_IN, defaultEnabled: undefined }]));
    const opt = await card();
    expect(within(opt).getByRole('switch', { name: LABEL })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(opt).queryByRole('button', { name: RESET })).toBeNull();
  });
});
