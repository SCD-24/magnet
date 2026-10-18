import { render, screen } from '@testing-library/react';
import { AgentText } from './AgentText';

describe('AgentText', () => {
  it('shows the reply text at once and swaps in the rendered markdown when the chunk loads', async () => {
    render(<AgentText text={'# Plan\n\n- one\n- two'} />);
    expect(screen.getByText(/Plan/)).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 3, name: 'Plan' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });
});
