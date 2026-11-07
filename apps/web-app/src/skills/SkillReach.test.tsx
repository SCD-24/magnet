import { act, fireEvent, render, screen, within } from '@testing-library/react';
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
const confirmDialog = () => screen.getByRole('dialog', { name: 'Make available to all agents' });
const confirmButton = () => within(confirmDialog()).getByRole('button', { name: 'Make available' });
const openAndConfirm = async () => {
  await click(widenButton());
  await click(confirmButton());
};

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

  it('asks first, naming the skill and that every agent gets it, and calls nothing yet', async () => {
    const { api, onWidened } = setup();
    await click(widenButton());
    expect(
      within(confirmDialog()).getByText(
        'Make Release notes available to all agents? Every agent will get this skill.',
      ),
    ).toBeVisible();
    expect(api.widen).not.toHaveBeenCalled();
    expect(onWidened).not.toHaveBeenCalled();
  });

  it('calls nothing when the dialog is cancelled', async () => {
    const { api, onWidened } = setup();
    await click(widenButton());
    await click(within(confirmDialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.widen).not.toHaveBeenCalled();
    expect(onWidened).not.toHaveBeenCalled();
  });

  it('widens once on confirm and then refreshes through onWidened with the skill name', async () => {
    const { api, onWidened } = setup();
    await openAndConfirm();
    expect(api.widen).toHaveBeenCalledTimes(1);
    expect(api.widen).toHaveBeenCalledWith('release-notes');
    expect(onWidened).toHaveBeenCalledWith('Release notes');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('ignores a second confirm while the widen is pending', async () => {
    const { api } = setup();
    api.widen.mockReturnValue(new Promise(() => undefined));
    await openAndConfirm();
    await click(confirmButton());
    expect(api.widen).toHaveBeenCalledTimes(1);
  });

  it('says in plain words when the widen fails and does not refresh', async () => {
    const { api, onWidened } = setup();
    api.widen.mockRejectedValue(new ApiError(HTTP_CONFLICT, 'conflict', 'skill_gone'));
    await openAndConfirm();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not make the skill available to all agents. Try again.',
    );
    expect(onWidened).not.toHaveBeenCalled();
    expect(confirmButton()).toBeEnabled();
  });

  it('reports an expired session', async () => {
    const { api, onUnauthorized } = setup();
    api.widen.mockRejectedValue(new ApiError(HTTP_UNAUTHORIZED, 'unauthorized'));
    await openAndConfirm();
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
