import { screen, waitFor } from '@testing-library/react';

/**
 * Finds the real composer, after the loading shell (which has its own composer) is gone.
 * @returns the message textarea of the loaded chat.
 */
export async function findComposer(): Promise<HTMLElement> {
  await waitFor(() => expect(screen.queryByText('Loading agents…')).not.toBeInTheDocument());
  return screen.findByLabelText('Message');
}
