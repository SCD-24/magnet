import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import {
  NO_ROUTING,
  RoutingFacts,
  SecretRoutingFields,
  routingInvalid,
  type RoutingValue,
} from './SecretRoutingFields';

const AGENTS: Agent[] = [
  { id: 'A1', handle: 'atlas', status: 'active' },
  { id: 'A2', handle: 'borealis', status: 'active' },
  { id: 'A3', handle: 'old', status: 'archived' },
];
const HOST = 'api.example.com';

function Harness({ start = NO_ROUTING }: { start?: RoutingValue }) {
  const [value, setValue] = useState(start);
  return (
    <>
      <SecretRoutingFields host={HOST} agents={AGENTS} value={value} onChange={setValue} />
      <output data-testid="out">{JSON.stringify(value)}</output>
    </>
  );
}

const out = (): RoutingValue => JSON.parse(screen.getByTestId('out').textContent ?? '{}');
const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add path prefix' }));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('routingInvalid', () => {
  it.each([
    ['no prefixes', [], false],
    ['a valid prefix', ['/repos/x'], false],
    ['a blank entry (dropped on send)', ['  '], false],
    ['a missing leading slash', ['repos'], true],
    ['a dot segment', ['/a/../b'], true],
    ['nine prefixes', Array.from({ length: 9 }, (_, i) => `/p${String(i)}`), true],
  ])('%s', (_name, pathPrefixes, bad) => {
    expect(routingInvalid({ ...NO_ROUTING, pathPrefixes }, HOST)).toBe(bad);
  });
});

describe('SecretRoutingFields prefixes', () => {
  it('shows the reason inline as an alert and clears it once valid', () => {
    render(<Harness />);
    add();
    type('Path prefix 1', 'repos');
    expect(screen.getByRole('alert')).toHaveTextContent('must start with /');
    expect(screen.getByLabelText('Path prefix 1')).toHaveAttribute('aria-invalid', 'true');
    type('Path prefix 1', '/repos/x%20y');
    expect(screen.getByRole('alert')).toHaveTextContent('must not contain percent-encoding');
    type('Path prefix 1', '/repos/x');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(out().pathPrefixes).toEqual(['/repos/x']);
  });

  it('removes an entry and stops adding at eight', () => {
    render(<Harness />);
    for (let i = 0; i < 8; i += 1) add();
    expect(screen.getByRole('button', { name: 'Add path prefix' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove path prefix 1' }));
    expect(out().pathPrefixes).toHaveLength(7);
    expect(screen.getByRole('button', { name: 'Add path prefix' })).toBeEnabled();
  });
});

describe('SecretRoutingFields agents', () => {
  it('says an empty selection means no agent, and warns about root', () => {
    render(<Harness />);
    expect(
      screen.getByText(
        'No agent can use this secret until you check it. On the shared computer, a checked agent gets it only during a command that asks for it. An agent with its own computer has it all the time.',
      ),
    ).toBeVisible();
    expect(screen.queryByText(/every agent can use this secret/)).toBeNull();
    expect(
      screen.getByText(
        'On a shared computer, an agent with root can pretend to be another of your agents. Only an agent with its own computer is fully separate.',
      ),
    ).toBeVisible();
    expect(out().agentIds).toEqual([]);
  });

  it('selects and deselects agents by checkbox', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('checkbox', { name: '@atlas' }));
    expect(out().agentIds).toEqual(['A1']);
    fireEvent.click(screen.getByRole('checkbox', { name: '@atlas' }));
    expect(out().agentIds).toEqual([]);
  });

  it('checks every non-archived agent with one button, then unchecks them all', () => {
    render(<Harness start={{ ...NO_ROUTING, agentIds: ['A2'] }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check all agents' }));
    expect(out().agentIds).toEqual(['A2', 'A1']);
    expect(screen.getByRole('checkbox', { name: '@atlas' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: '@old' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Uncheck all agents' }));
    expect(out().agentIds).toEqual([]);
    expect(screen.getByRole('button', { name: 'Check all agents' })).toHaveAttribute(
      'type',
      'button',
    );
  });
});

describe('SecretRoutingFields switches', () => {
  it('disables the host default without prefixes and explains why', () => {
    render(<Harness />);
    const sw = screen.getByRole('switch', { name: 'Use for other requests to this host' });
    expect(sw).toBeDisabled();
    expect(screen.getByText(/Add a path prefix to use this/)).toBeVisible();
  });

  it('toggles the host default once a prefix exists, and resets it when the prefixes go', () => {
    render(<Harness start={{ ...NO_ROUTING, pathPrefixes: ['/a'] }} />);
    const sw = screen.getByRole('switch', { name: 'Use for other requests to this host' });
    fireEvent.click(sw);
    expect(out().unscopedDefault).toBe(true);
    expect(sw).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Remove path prefix 1' }));
    expect(out()).toMatchObject({ pathPrefixes: [], unscopedDefault: false });
  });

  it("toggles keeping the tool's own login", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('switch', { name: "Keep the tool's own login" }));
    expect(out().respectExistingAuth).toBe(true);
  });
});

describe('RoutingFacts', () => {
  it('compacts long agent lists behind an inline toggle', () => {
    const manyAgents: Agent[] = [
      { id: 'A1', handle: 'atlas', status: 'active' },
      { id: 'A2', handle: 'borealis', status: 'active' },
      { id: 'A3', handle: 'cygnus', status: 'active' },
      { id: 'A4', handle: 'draco', status: 'active' },
    ];
    const row = {
      pathPrefixes: [],
      agentIds: ['A1', 'A2', 'A3', 'A4'],
    } as unknown as SecretSummary;
    const { container } = render(
      <dl>
        <RoutingFacts row={row} agents={manyAgents} />
      </dl>,
    );
    expect(container).toHaveTextContent('@atlas, @borealis');
    expect(container).not.toHaveTextContent('@draco');
    fireEvent.click(screen.getByRole('button', { name: '+2 more' }));
    expect(container).toHaveTextContent('@atlas, @borealis, @cygnus, @draco');
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(container).not.toHaveTextContent('@draco');
  });
});
