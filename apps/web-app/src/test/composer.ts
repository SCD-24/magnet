import { screen, waitFor } from '@testing-library/react';

export async function findComposer(): Promise<HTMLElement> {
  await waitFor(() => expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument());
  return screen.findByLabelText('Message');
}
