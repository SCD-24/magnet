import { render, screen } from '@testing-library/react';
import { Composer } from './Composer';

describe('Composer', () => {
  it('does not take focus by default', () => {
    render(<Composer busy={false} onSend={jest.fn()} />);
    expect(screen.getByLabelText('Message')).not.toHaveFocus();
  });

  it('focuses the message box on mount when focusOnMount is set', () => {
    render(<Composer busy={false} onSend={jest.fn()} focusOnMount />);
    expect(screen.getByLabelText('Message')).toHaveFocus();
  });
});
