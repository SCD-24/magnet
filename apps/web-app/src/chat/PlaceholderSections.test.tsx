import { render, screen } from '@testing-library/react';
import { PlaceholderSections } from './PlaceholderSections';
import { enabledPlaceholderSections } from './placeholderSections';

describe('PlaceholderSections', () => {
  it('renders Routines then Computer headings, each with a Coming soon badge', () => {
    render(<PlaceholderSections />);
    const headings = screen.getAllByRole('heading', { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(['Routines', 'Computer']);
    expect(screen.getAllByText('Coming soon')).toHaveLength(2);
  });

  it('shows a one-line description without any control', () => {
    render(<PlaceholderSections />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(document.querySelector('[aria-expanded]')).toBeNull();
    expect(document.querySelector('[hidden]')).toBeNull();
    for (const section of enabledPlaceholderSections()) {
      expect(screen.getByText(section.description)).toBeVisible();
    }
  });

  it('labels each section region by its heading', () => {
    render(<PlaceholderSections />);
    expect(screen.getByRole('region', { name: 'Routines' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Computer' })).toBeInTheDocument();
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

  it('keeps each description to one short line', () => {
    for (const section of enabledPlaceholderSections()) {
      expect(section.description.length).toBeLessThanOrEqual(45);
    }
  });
});
