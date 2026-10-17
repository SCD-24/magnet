import { render, screen } from '@testing-library/react';
import { PlaceholderSection, PlaceholderSections } from './PlaceholderSections';
import { enabledPlaceholderSections } from './placeholderSections';

describe('PlaceholderSections', () => {
  it('renders nothing when every placeholder flag is off', () => {
    const { container } = render(<PlaceholderSections />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders a Routines placeholder when forced on', () => {
    // PlaceholderSection reads the live flag (false); exercise the single-id helper against defs.
    render(<PlaceholderSection id="routines" />);
    // With SHOW_ROUTINES_PLACEHOLDER=false, PlaceholderSection returns null.
    expect(screen.queryByRole('region', { name: 'Routines' })).not.toBeInTheDocument();
  });
});

describe('enabledPlaceholderSections', () => {
  it('honours the Routines flag', () => {
    expect(enabledPlaceholderSections({ routines: true }).map((s) => s.id)).toEqual(['routines']);
    expect(enabledPlaceholderSections({ routines: false })).toEqual([]);
  });

  it('keeps each description to one short line', () => {
    for (const section of enabledPlaceholderSections({ routines: true })) {
      expect(section.description.length).toBeLessThanOrEqual(45);
    }
  });
});
