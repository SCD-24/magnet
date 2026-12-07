import { fireEvent, render, screen } from '@testing-library/react';
import {
  AgentOpenerProvider,
  CurrentAgentProvider,
  parseAgentHref,
  type AgentOpener,
} from '../agentOpener';
import { Markdown } from './Markdown';

const DEV = '01AAAAAAAAAAAAAAAAAAAAAAE1';
const OLD = '01AAAAAAAAAAAAAAAAAAAAAAE2';
const GONE = '01AAAAAAAAAAAAAAAAAAAAAAE3';

function link(id: string, label = 'label'): string {
  return '[' + label + '](magnet://agent/' + id + ')';
}

function renderWith(text: string, overrides: Partial<AgentOpener> = {}) {
  const open = jest.fn();
  const opener: AgentOpener = {
    agents: [{ id: DEV, handle: '@dev-agent' }],
    archivedAgents: [{ id: OLD, handle: 'retired' }],
    open,
    ...overrides,
  };
  const view = render(
    <AgentOpenerProvider value={opener}>
      <Markdown text={text} />
    </AgentOpenerProvider>,
  );
  return { ...view, open };
}

describe('AgentPill in a reply', () => {
  it('renders an active agent as a button with its current handle, not the link text', () => {
    const { open } = renderWith('Ask ' + link(DEV, '@somebody-else') + ' about it.');
    const pill = screen.getByRole('button', { name: 'Open chat with @dev-agent' });
    expect(pill).toHaveTextContent('@dev-agent');
    expect(pill).toHaveAttribute('type', 'button');
    expect(pill).toHaveAttribute('title', '@dev-agent');
    expect(screen.queryByText('@somebody-else')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(pill);
    expect(open).toHaveBeenCalledWith(DEV);
  });

  it('opens an archived agent and labels it Archived', () => {
    const { open } = renderWith('See ' + link(OLD));
    const pill = screen.getByRole('button', { name: 'Open chat with @retired (archived)' });
    expect(pill).toHaveTextContent('Archived');
    fireEvent.click(pill);
    expect(open).toHaveBeenCalledWith(OLD);
  });

  it('shows plain text for an id that is not the user’s agent', () => {
    const { container, open } = renderWith('Ask ' + link(GONE, '@ghost') + ' now');
    expect(screen.queryByRole('button')).toBeNull();
    expect(container).toHaveTextContent('Ask an agent now');
    expect(container).not.toHaveTextContent(GONE);
    expect(container).not.toHaveTextContent('@ghost');
    expect(open).not.toHaveBeenCalled();
  });

  it('shows plain text when no agent list is provided', () => {
    const { container } = render(<Markdown text={'Ask ' + link(DEV)} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(container).toHaveTextContent('Ask an agent');
  });

  it('keeps a long handle whole in the name and title', () => {
    const long = 'a-very-long-handle-that-keeps-going-and-going';
    renderWith(link(DEV), { agents: [{ id: DEV, handle: long }] });
    const pill = screen.getByRole('button', { name: 'Open chat with @' + long });
    expect(pill).toHaveAttribute('title', '@' + long);
  });

  it.each([
    ['a lowercase id', 'magnet://agent/' + DEV.toLowerCase()],
    ['extra path', 'magnet://agent/' + DEV + '/extra'],
    ['a query', 'magnet://agent/' + DEV + '?x=1'],
    ['a fragment', 'magnet://agent/' + DEV + '#x'],
    ['a handle instead of an id', 'magnet://agent/dev-agent'],
    ['a short id', 'magnet://agent/' + DEV.slice(1)],
    ['another magnet host', 'magnet://settings/' + DEV],
    ['an upper-case scheme', 'MAGNET://agent/' + DEV],
    ['no slashes', 'magnet:agent/' + DEV],
    ['an encoded newline', 'magnet://agent/' + DEV + '%0A'],
  ])('drops %s to plain text', (_name, href) => {
    const { container } = renderWith('before [label](' + href + ') after');
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container).toHaveTextContent('before label after');
  });

  it('does not accept a magnet agent URL as an image source', () => {
    const { container } = renderWith('![pic](magnet://agent/' + DEV + ')');
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
});

describe('AgentPill in its own agent’s chat', () => {
  function inChatOf(currentId: string, text: string) {
    const opener: AgentOpener = {
      agents: [{ id: DEV, handle: '@dev-agent' }],
      archivedAgents: [{ id: OLD, handle: 'retired' }],
      open: jest.fn(),
    };
    return render(
      <AgentOpenerProvider value={opener}>
        <CurrentAgentProvider value={currentId}>
          <Markdown text={text} />
        </CurrentAgentProvider>
      </AgentOpenerProvider>,
    );
  }

  it('marks only the pill of the open chat as current, and keeps it a button', () => {
    inChatOf(DEV, 'See ' + link(DEV) + ' and ' + link(OLD));
    const own = screen.getByRole('button', { name: 'Open chat with @dev-agent' });
    expect(own).toHaveAttribute('aria-current', 'true');
    const other = screen.getByRole('button', { name: 'Open chat with @retired (archived)' });
    expect(other).not.toHaveAttribute('aria-current');
  });

  it('marks nothing outside an agent chat', () => {
    renderWith('See ' + link(DEV));
    expect(screen.getByRole('button')).not.toHaveAttribute('aria-current');
  });
});

describe('parseAgentHref', () => {
  it('returns the ULID of an exact agent link only', () => {
    expect(parseAgentHref('magnet://agent/' + DEV)).toBe(DEV);
    expect(parseAgentHref('magnet://agent/' + DEV + '\n')).toBeUndefined();
    expect(parseAgentHref('https://x/magnet://agent/' + DEV)).toBeUndefined();
  });
});
