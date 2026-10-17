import { render, screen } from '@testing-library/react';
import { PlaceholderSection, PlaceholderSections } from './PlaceholderSections';
import { enabledPlaceholderSections } from './placeholderSections';

describe('PlaceholderSections', () => {
  it('renders the Routines heading with a Coming soon badge and no Computer placeholder', () => {
    render(<PlaceholderSections />);
    const headings = screen.getAllByRole('heading', { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(['Routines']);
    expect(screen.getAllByText('Coming soon')).toHaveLength(1);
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
    render(<PlaceholderSection id="routines" />);
    expect(screen.getByRole('region', { name: 'Routines' })).toBeInTheDocument();
  });
});

describe('enabledPlaceholderSections', () => {
  it('honours the Routines flag', () => {
    expect(enabledPlaceholderSections({ routines: true }).map((s) => s.id)).toEqual(['routines']);
    expect(enabledPlaceholderSections({ routines: false })).toEqual([]);
  });

  it('keeps each description to one short line', () => {
    for (const section of enabledPlaceholderSections()) {
      expect(section.description.length).toBeLessThanOrEqual(45);
    }
  });
});
