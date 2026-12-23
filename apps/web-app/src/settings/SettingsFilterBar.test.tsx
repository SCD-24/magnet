import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { SettingsFilterBar } from './SettingsFilterBar';
import { searchSettings } from './settingsSearchIndex';

function Harness() {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'active'>('all');
  return (
    <SettingsFilterBar
      searchLabel="Search items"
      searchPlaceholder="Search items…"
      query={query}
      onQueryChange={setQuery}
      filters={[
        { id: 'all', label: 'All', count: 3 },
        { id: 'active', label: 'Active', count: 2 },
      ]}
      activeFilter={filter}
      onFilterChange={setFilter}
      filterGroupLabel="Filter status"
      summary={query ? `Query: ${query}` : undefined}
    />
  );
}

describe('SettingsFilterBar', () => {
  it('updates search query, clears via button and Escape, and toggles filter chips', () => {
    render(<Harness />);
    const input = screen.getByRole('searchbox', { name: 'Search items' });
    fireEvent.change(input, { target: { value: 'github' } });
    expect(screen.getByText('Query: github')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: 'token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search items' }));
    expect(input).toHaveValue('');
    const activeChip = screen.getByRole('button', { name: /^Active/ });
    expect(activeChip).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(activeChip);
    expect(activeChip).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('searchSettings', () => {
  it('matches settings pages and sections only within available pages', () => {
    const withAdmin = searchSettings('feedback', ['account', 'people']);
    expect(withAdmin.map((entry) => entry.page)).toContain('people');
    const withoutAdmin = searchSettings('feedback', ['account', 'appearance']);
    expect(withoutAdmin).toEqual([]);
    const secrets = searchSettings('secrets', ['account', 'tools']);
    expect(secrets[0]).toMatchObject({ page: 'account', row: 'secrets' });
  });
});
