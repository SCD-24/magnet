import { fireEvent, render, screen } from '@testing-library/react';
import { CreateAgentDialog, SEED_COMMAND } from './CreateAgentDialog';

describe('CreateAgentDialog', () => {
  it('shows the seed command and a Close button', () => {
    const onClose = jest.fn();
    render(<CreateAgentDialog onClose={onClose} onCheck={jest.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Create your first agent' })).toBeInTheDocument();
    expect(screen.getByText(SEED_COMMAND)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on Escape', () => {
    const onClose = jest.fn();
    render(<CreateAgentDialog onClose={onClose} onCheck={jest.fn()} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('checks for the agent and reports when none was found', async () => {
    const onCheck = jest.fn().mockResolvedValue(undefined);
    render(<CreateAgentDialog onClose={jest.fn()} onCheck={onCheck} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check for my agent' }));
    expect(onCheck).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/No agent found yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check for my agent' })).toBeEnabled();
  });
});
