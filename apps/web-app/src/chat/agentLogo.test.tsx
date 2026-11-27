import { render, screen, within } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail } from './AgentRail';
import { Thread } from './Thread';
import { agentInitials, agentLogo, agentRoleTitle } from './agentLogo';

const agent = (id: string, handle: string): Agent => ({ id, handle, status: 'active' });

describe('agentLogo', () => {
  it('maps role keywords in the handle to colored logos', () => {
    expect(agentLogo(agent('1', 'api-architect')).variant).toBe('architect');
    expect(agentLogo(agent('1', 'frontend-dev')).src).toBe('/brand/logo-agent-dev.svg');
    expect(agentLogo(agent('1', 'qa-bot')).variant).toBe('qa');
    expect(agentLogo(agent('1', 'product')).variant).toBe('pm');
    expect(agentLogo(agent('1', 'ux-lead')).variant).toBe('design');
    expect(agentLogo(agent('1', 'ApiArchitect')).variant).toBe('architect');
  });

  it('lets an earlier role win when several keywords appear', () => {
    expect(agentLogo(agent('1', 'design-dev')).variant).toBe('design');
  });

  it('reads a role from the id when the handle has none', () => {
    expect(agentLogo(agent('team-qa', 'atlas')).variant).toBe('qa');
  });

  it('uses a stable neutral logo when nothing matches', () => {
    const first = agentLogo(agent('atlas', 'atlas'));
    expect(first.matched).toBe(false);
    expect(first.variant).toMatch(/^neutral-/);
    expect(first.src).toBe(`/brand/logo-agent-${first.variant}.svg`);
    expect(agentLogo(agent('atlas', 'bolt'))).toEqual(first);
  });

  it('builds initials from the handle', () => {
    expect(agentInitials('atlas')).toBe('AT');
    expect(agentInitials('front-end')).toBe('FE');
    expect(agentInitials('')).toBe('?');
  });
});

describe('agentRoleTitle', () => {
  it.each([
    ['api-architect', 'Architect'],
    ['frontend-dev', 'Developer'],
    ['qa-bot', 'QA'],
    ['product', 'Product manager'],
    ['ux-lead', 'Designer'],
    ['atlas', 'Agent'],
  ])('titles %s as %s', (handle, title) => {
    expect(agentRoleTitle(agent('1', handle))).toBe(title);
  });
});

describe('agent avatars', () => {
  it('shows the role logo on the rail and keeps the handle as the name', () => {
    render(
      <AgentRail
        agents={[agent('1', 'api-architect')]}
        selectedId="1"
        onSelect={() => undefined}
      />,
    );
    const item = screen.getByRole('button', { name: '@api-architect' });
    expect(within(item).queryByRole('img', { name: 'magnet' })).toBeNull();
    expect(document.querySelector('.agent-avatar')).toHaveAttribute('data-variant', 'architect');
  });

  it('draws the mark inline, so there is no image to fail and no initials fallback', () => {
    render(<AgentRail agents={[agent('1', 'atlas')]} selectedId="1" onSelect={() => undefined} />);
    expect(document.querySelector('img.agent-avatar')).toBeNull();
    expect(document.querySelector('svg.agent-avatar')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: '@atlas' })).toBeInTheDocument();
  });

  it('shows the agent logo on a reply and not on a user turn', () => {
    const { rerender } = render(
      <Thread
        turns={[{ id: 't1', role: 'agent', text: 'hello', agentId: 'qa-1' }]}
        agents={[agent('qa-1', 'qa-bot')]}
      />,
    );
    expect(document.querySelector('.agent-avatar')).toHaveAttribute('data-variant', 'qa');
    rerender(
      <Thread
        turns={[{ id: 't2', role: 'user', text: 'hello' }]}
        agents={[agent('qa-1', 'qa-bot')]}
      />,
    );
    expect(document.querySelector('.agent-avatar')).toBeNull();
  });
});
