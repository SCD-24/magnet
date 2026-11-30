import { fireEvent, render, screen } from '@testing-library/react';
import { CommandNotice } from './CommandNotice';

describe('CommandNotice', () => {
  it('announces the title and body and can be dismissed', () => {
    const onDismiss = jest.fn();
    render(<CommandNotice notice={{ title: 'Status', body: 'Running.' }} onDismiss={onDismiss} />);
    const card = screen.getByRole('status');
    expect(card).toHaveTextContent('Status');
    expect(card).toHaveTextContent('Running.');
    expect(card).toHaveClass('command-notice-info');
    expect(screen.queryByRole('list')).toBeNull();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    expect(dismiss).toHaveAccessibleDescription('Status');
    fireEvent.click(dismiss);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('is a labelled group, not a live region, when announced elsewhere', () => {
    render(<CommandNotice notice={{ title: 'Status' }} onDismiss={jest.fn()} announce={false} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('group', { name: 'Status' })).toBeInTheDocument();
  });

  it('lists items, runs linked items and actions without dismissing', () => {
    const open = jest.fn();
    const confirm = jest.fn();
    const onDismiss = jest.fn();
    const notice = {
      title: 'Approvals',
      tone: 'error' as const,
      items: [
        { label: '/help', detail: 'List commands' },
        { label: 'Send mail', run: open },
      ],
      actions: [{ label: 'Confirm', run: confirm }],
    };
    render(<CommandNotice notice={notice} onDismiss={onDismiss} />);
    expect(screen.getByRole('status')).toHaveClass('command-notice-error');
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('/help List commands');
    expect(screen.queryByRole('button', { name: '/help' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send mail' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('shows a gauge with its reading in words', () => {
    const meter = { value: 50, max: 200, label: 'Context window in use', text: '50 of 200 tokens' };
    render(<CommandNotice notice={{ title: 'Context', meter }} onDismiss={jest.fn()} />);
    const gauge = screen.getByRole('meter', { name: 'Context window in use' });
    expect(gauge).toHaveAttribute('value', '50');
    expect(gauge).toHaveAttribute('max', '200');
    expect(screen.getByText('50 of 200 tokens')).toBeInTheDocument();
  });
});
