import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../api';
import { SkillReach } from './SkillReach';
import type { SkillItem, SkillReachApi } from './skillsApi';

const HTTP_CONFLICT = 409;
const HTTP_UNAUTHORIZED = 401;
const SCOPED: SkillItem = {
  key: 'release-notes',
  builtin: false,
  customized: false,
  name: 'Release notes',
  description: 'Write the release notes.',
  instructions: 'List every change.',
  scope_agent_id: 'A1',
  scope_agent_name: 'Atlas',
};
const UNNAMED: SkillItem = { ...SCOPED, scope_agent_name: null };
const UNSCOPED: SkillItem = {
  key: 'release-notes',
  builtin: false,
  customized: false,
  name: 'Release notes',
  description: 'Write the release notes.',
  instructions: 'List every change.',
};

function setup(skill: SkillItem = SCOPED) {
  const api = { widen: jest.fn().mockResolvedValue(undefined) } satisfies Record<
    keyof SkillReachApi,
    jest.Mock
  >;
  const onUnauthorized = jest.fn();
  const onWidened = jest.fn();
  const reach = { api, onUnauthorized, onWidened };
  const { container } = render(<SkillReach skill={skill} reach={reach} />);
  return { api, container, onUnauthorized, onWidened };
}

const click = (el: HTMLElement) => act(async () => fireEvent.click(el));
const widenButton = () => screen.getByRole('button', { name: 'Make available to all agents' });

describe('SkillReach', () => {
  it('shows Only the scoped agent’s name', () => {
    setup();
    expect(screen.getByText('Only Atlas')).toBeInTheDocument();
  });

  it('shows Only one agent when the scoped agent no longer has a name', () => {
    setup(UNNAMED);
    expect(screen.getByText('Only one agent')).toBeInTheDocument();
  });

  it('renders nothing for an unscoped skill', () => {
    const { container } = setup(UNSCOPED);
    expect(container).toBeEmptyDOMElement();
  });

  it('widens once and then refreshes through onWidened with the skill name', async () => {
    const { api, onWidened } = setup();
    await click(widenButton());
    expect(api.widen).toHaveBeenCalledTimes(1);
    expect(api.widen).toHaveBeenCalledWith('release-notes');
    expect(onWidened).toHaveBeenCalledWith('Release notes');
  });

  it('ignores a second click while the widen is pending', async () => {
    const { api } = setup();
    api.widen.mockReturnValue(new Promise(() => undefined));
    await click(widenButton());
    await click(widenButton());
    expect(api.widen).toHaveBeenCalledTimes(1);
  });

  it('says in plain words when the widen fails and does not refresh', async () => {
    const { api, onWidened } = setup();
    api.widen.mockRejectedValue(new ApiError(HTTP_CONFLICT, 'conflict', 'skill_gone'));
    await click(widenButton());
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not make the skill available to all agents. Try again.',
    );
    expect(onWidened).not.toHaveBeenCalled();
    expect(widenButton()).toBeEnabled();
  });

  it('reports an expired session', async () => {
    const { api, onUnauthorized } = setup();
    api.widen.mockRejectedValue(new ApiError(HTTP_UNAUTHORIZED, 'unauthorized'));
    await click(widenButton());
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('is a native button, so keyboard activation reaches the same handler', () => {
    setup();
    const button = widenButton();
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveAttribute('type', 'button');
    button.focus();
    expect(button).toHaveFocus();
  });

  it('shows only the badge when the page has no widen client', () => {
    render(<SkillReach skill={SCOPED} />);
    expect(screen.getByText('Only Atlas')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
