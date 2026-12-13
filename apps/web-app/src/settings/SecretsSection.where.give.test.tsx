import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, within } from '@testing-library/react';
import { SET, answer, cell, own, setup, shared } from './whereTestKit';

describe('Where it works: give an agent its own computer', () => {
  it('one agent: a button with the secret name for screen readers, nothing saved on click', async () => {
    const give = jest.fn();
    const view = await setup(
      answer([shared({ state: 'withheld_shared_computer', rootNow: true })]),
      { give },
    );
    const button = within(cell()).getByRole('button', {
      name: 'Give @atlas its own computer to use github-token',
    });
    expect(button).toHaveTextContent('Give @atlas its own computer');
    expect(
      within(cell()).getByText(/Takes effect the next time @atlas's computer wakes up\./),
    ).toBeInTheDocument();
    fireEvent.click(button);
    expect(give).toHaveBeenCalledWith('A1');
    expect(view.secrets.updateRouting).not.toHaveBeenCalled();
  });

  it('several agents: a disclosure with one button each; Escape closes it and returns focus', async () => {
    const give = jest.fn();
    await setup(answer([shared({ agentIds: ['A1', 'A2'] })]), { give });
    const toggle = within(cell()).getByRole('button', {
      name: 'Give an agent its own computer to use github-token',
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const second = within(cell()).getByRole('button', { name: '@borealis to use github-token' });
    expect(second).toBeVisible();
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
    fireEvent.click(toggle);
    fireEvent.click(within(cell()).getByRole('button', { name: '@borealis to use github-token' }));
    expect(give).toHaveBeenCalledWith('A2');
  });

  it('is offered on attached, withheld and needs_window shared lines only', async () => {
    const give = jest.fn();
    await setup(
      answer([
        shared({ state: 'attached' }),
        shared({ id: 'b', state: 'withheld_shared_computer', rootNow: true }),
        shared({ id: 'c', state: 'needs_window' }),
      ]),
      { give },
    );
    expect(
      within(cell()).getAllByRole('button', { name: /^Give @atlas its own computer/ }),
    ).toHaveLength(3);
  });

  it('needs_window with root: the root warning and the give-own button show together (#45 W6b)', async () => {
    const give = jest.fn();
    await setup(answer([shared({ state: 'needs_window', rootNow: true })]), { give });
    expect(within(cell()).getByText('Only during a command')).toBeInTheDocument();
    expect(within(cell()).getByText('Only during a command that asks for it.')).toBeVisible();
    expect(
      within(cell()).getByText(
        'Another agent with root on this computer can also use it while the command runs.',
      ),
    ).toBeVisible();
    fireEvent.click(within(cell()).getByRole('button', { name: /^Give @atlas its own computer/ }));
    expect(give).toHaveBeenCalledWith('A1');
  });

  it('is not offered when the app cannot open the Computer tab, or for E, G and own computers', async () => {
    await setup(
      answer([
        shared(),
        own({ id: 'o' }),
        shared({ id: 'e', state: 'secret_not_attached_to_you' }),
        shared({ id: 'g', state: 'odd' }),
      ]),
    );
    expect(within(cell()).queryByRole('button', { name: /its own computer/ })).toBeNull();
  });
});

describe('Where it works: long lists', () => {
  it('shows three computers, shared first, then the rest on request', async () => {
    const lines = [
      own({ id: 'o2', agentIds: ['A2'] }),
      own({ id: 'o1', agentIds: ['A1'] }),
      shared(),
      own({ id: 'o3', agentIds: ['A3'] }),
    ];
    await setup(answer(lines));
    const titles = () =>
      within(cell())
        .getAllByText(/computer$/)
        .map((n) => n.textContent);
    expect(titles()).toEqual([
      'Shared computer',
      "@atlas's own computer",
      "@borealis's own computer",
    ]);
    fireEvent.click(within(cell()).getByRole('button', { name: 'Show 1 more computers' }));
    expect(titles()).toHaveLength(4);
  });

  it('names two agents and expands the rest in place', async () => {
    await setup(answer([shared({ agentIds: ['A1', 'A2', 'A3'] })]), {
      rows: [{ ...SET, agentIds: ['A1', 'A2', 'A3'] }],
    });
    expect(within(cell()).getByText(/Agents: @atlas, @borealis/)).toBeInTheDocument();
    fireEvent.click(within(cell()).getByRole('button', { name: '1 more' }));
    expect(within(cell()).getByText(/Agents: @atlas, @borealis, @cygnus/)).toBeInTheDocument();
  });
});

describe('copy rules', () => {
  const files = [
    'SecretsSection.tsx',
    'SecretRoutingFields.tsx',
    'SecretRoutingEdit.tsx',
    'WhereCell.tsx',
    'WhereChip.tsx',
    'GiveOwnComputer.tsx',
    'secretWhereCopy.ts',
    'useSecretWhere.ts',
  ];

  it.each(files)(
    '%s never tells the user to reset and never says "limits ordinary use"',
    (file) => {
      const source = readFileSync(join(__dirname, file), 'utf8');
      expect(source).not.toMatch(/reset/i);
      expect(source).not.toContain('limits ordinary use');
    },
  );
});
