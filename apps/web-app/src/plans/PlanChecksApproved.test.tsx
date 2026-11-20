import { fireEvent, render, screen, within } from '@testing-library/react';
import type { RepoCheckView } from '@magnet/api-contract/plan-view';
import { PlanChecksApproved } from './PlanChecksApproved';

const HASH = 'c'.repeat(64);

function check(over: Partial<RepoCheckView> = {}): RepoCheckView {
  return {
    id: 'unit',
    tier: 'fast',
    command: 'pnpm test',
    script_text: 'vitest run',
    script_sha256: HASH,
    approval_hash: HASH,
    paths: ['src/a', 'src/b'],
    affected_command: null,
    report_path: null,
    timeout_s: 600,
    enabled: true,
    approved_at: '2026-11-20T09:00:00Z',
    script_bound: true,
    ...over,
  };
}

function setup(approved: RepoCheckView[], noChecks = false) {
  const actions = {
    busy: false,
    setEnabled: jest.fn(),
    setPaths: jest.fn(),
    remove: jest.fn(),
    setNoChecks: jest.fn(),
  };
  render(<PlanChecksApproved approved={approved} noChecks={noChecks} actions={actions} />);
  return actions;
}

describe('PlanChecksApproved', () => {
  it('lists tier, id and command and turns a check off through the hook', () => {
    const actions = setup([check()]);
    const row = screen.getByRole('row', { name: /unit/ });
    expect(within(row).getByText('fast')).toBeInTheDocument();
    expect(within(row).getByText('pnpm test')).toBeInTheDocument();
    const on = screen.getByRole('switch', { name: 'Check unit on' });
    expect(on).toBeChecked();
    fireEvent.click(on);
    expect(actions.setEnabled).toHaveBeenCalledWith('unit', false);
  });

  it('removes only after the confirm step', () => {
    const actions = setup([check()]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove unit' }));
    expect(actions.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel removing unit' }));
    expect(screen.queryByRole('button', { name: 'Confirm removing unit' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove unit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm removing unit' }));
    expect(actions.remove).toHaveBeenCalledWith('unit');
  });

  it('shows the script as literal text and saves the edited paths', () => {
    const actions = setup([check({ script_text: '<b>x</b>' })]);
    expect(screen.getByText('<b>x</b>')).toBeInTheDocument();
    const paths = screen.getByRole('textbox', { name: 'Paths of unit' });
    expect(paths).toHaveValue('src/a\nsrc/b');
    fireEvent.change(paths, { target: { value: 'src/c\n\n  src/d ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save paths of unit' }));
    expect(actions.setPaths).toHaveBeenCalledWith('unit', ['src/c', 'src/d']);
  });

  it('re-syncs the paths draft from the server unless the user edited it', () => {
    const actions = {
      busy: false,
      setEnabled: jest.fn(),
      setPaths: jest.fn(),
      remove: jest.fn(),
      setNoChecks: jest.fn(),
    };
    const view = (paths: string[]) => (
      <PlanChecksApproved approved={[check({ paths })]} noChecks={false} actions={actions} />
    );
    const { rerender } = render(view(['src/a']));
    const box = () => screen.getByRole('textbox', { name: 'Paths of unit' });
    rerender(view(['src/z']));
    expect(box()).toHaveValue('src/z');
    fireEvent.change(box(), { target: { value: 'mine' } });
    rerender(view(['src/y']));
    expect(box()).toHaveValue('mine');
  });

  it('says an unbound check is approved by its command text only', () => {
    setup([check({ script_bound: false, script_text: '' })]);
    expect(
      screen.getByText(
        'This command names no script, so nothing is bound: you approve the command text only.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the no-checks switch with its note', () => {
    const actions = setup([], true);
    const box = screen.getByRole('switch', { name: 'This repository has no checks' });
    expect(box).toBeChecked();
    expect(screen.getByText('Plans for it can then ship without a check run.')).toBeInTheDocument();
    fireEvent.click(box);
    expect(actions.setNoChecks).toHaveBeenCalledWith(false);
  });

  it('disables the controls while an action runs', () => {
    const actions = {
      busy: true,
      setEnabled: jest.fn(),
      setPaths: jest.fn(),
      remove: jest.fn(),
      setNoChecks: jest.fn(),
    };
    render(<PlanChecksApproved approved={[check()]} noChecks={false} actions={actions} />);
    expect(screen.getByRole('switch', { name: 'Check unit on' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove unit' })).toBeDisabled();
  });
});
