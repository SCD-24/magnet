import { fireEvent, render, screen } from '@testing-library/react';
import { PlaceholderSections } from './PlaceholderSections';
import { enabledPlaceholderSections } from './placeholderSections';

describe('PlaceholderSections', () => {
  it('renders Routines then Computer collapsed with a Coming soon tag', () => {
    render(<PlaceholderSections />);
    const headings = screen.getAllByRole('heading', { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual([
      'RoutinesComing soon',
      'ComputerComing soon',
    ]);
    for (const name of ['Routines', 'Computer']) {
      const toggle = screen.getByRole('button', { name });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).not.toHaveTextContent('Coming soon');
    }
    expect(screen.getAllByText('Coming soon')).toHaveLength(2);
  });

  it('exposes only the two toggle buttons and no other controls', () => {
    render(<PlaceholderSections />);
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('expands and collapses the description from the toggle', () => {
    render(<PlaceholderSections />);
    const toggle = screen.getByRole('button', { name: 'Routines' });
    const description = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(description).toHaveAttribute('hidden');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(description).not.toHaveAttribute('hidden');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(description).toHaveAttribute('hidden');
  });

  it('labels each section region by its heading', () => {
    render(<PlaceholderSections />);
    expect(screen.getByRole('region', { name: /^Routines/ })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /^Computer/ })).toBeInTheDocument();
  });
});

describe('enabledPlaceholderSections', () => {
  it('honours each flag independently', () => {
    expect(
      enabledPlaceholderSections({ routines: true, computer: false }).map((s) => s.id),
    ).toEqual(['routines']);
    expect(
      enabledPlaceholderSections({ routines: false, computer: true }).map((s) => s.id),
    ).toEqual(['computer']);
    expect(enabledPlaceholderSections({ routines: false, computer: false })).toEqual([]);
  });
});
