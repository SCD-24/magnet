import { useMemo, useState } from 'react';
import { VM_BASE_COMMANDS, VM_FACTS, VM_NOT_INSTALLED } from '@magnet/api-contract';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
import { SettingsPage } from '../settings/SettingsPage';
import { GuidanceSection } from './GuidanceSection';
import type { GuidanceItem, SystemApi } from './systemApi';
import { LOAD_FAILED, useSystemGuidance, type GuidanceState } from './useSystemGuidance';

const DESCRIPTION = 'The guidance every agent gets, which you can edit or reset to the default.';
const LEARN_MORE = 'Edit any part to fit how you work, or reset it to the default.';
const FACTS_TITLE = 'What agents know about their computer (read-only)';

type GuidanceFilter = 'all' | 'customized' | 'default';

export interface SystemPageProps {
  api: SystemApi;
  onUnauthorized: () => void;
}

function FactList({ heading, items }: { heading?: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      {heading && <h4>{heading}</h4>}
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

const COMMANDS = VM_BASE_COMMANDS.map(({ command, package: pkg }) =>
  pkg ? `${command} (${pkg})` : command,
);

function Facts() {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();
  const match = (item: string) => !trimmed || item.toLowerCase().includes(trimmed);
  const facts = VM_FACTS.filter(match);
  const commands = COMMANDS.filter(match);
  const missing = VM_NOT_INSTALLED.filter(match);
  return (
    <details className="system-facts">
      <summary>{FACTS_TITLE}</summary>
      <div className="system-facts-search">
        <SettingsFilterBar
          searchLabel="Search computer facts"
          searchPlaceholder="Filter commands and environment facts…"
          query={query}
          onQueryChange={setQuery}
        />
      </div>
      <div className="system-facts-columns">
        <FactList items={facts} />
        <FactList heading="Installed commands" items={commands} />
        <FactList heading="Not installed" items={missing} />
      </div>
    </details>
  );
}

function sectionMatches(item: GuidanceItem, query: string, filter: GuidanceFilter): boolean {
  if (filter === 'customized' && !item.customized) return false;
  if (filter === 'default' && item.customized) return false;
  if (!query) return true;
  const hay = `${item.title} ${item.description} ${item.text}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

const EMPTY_SECTIONS: GuidanceItem[] = [];

function GuidanceList({
  visible,
  state,
  onClear,
}: {
  visible: GuidanceItem[];
  state: GuidanceState;
  onClear: () => void;
}) {
  if (visible.length === 0) {
    return (
      <div className="empty-state">
        <p className="settings-empty">No guidance sections match your filter.</p>
        <button type="button" className="button button-sm" onClick={onClear}>
          Clear filters
        </button>
      </div>
    );
  }
  return (
    <div className="settings-guidance-grid">
      {visible.map((section) => (
        <GuidanceSection
          key={section.key}
          section={section}
          onSave={(text) => state.save(section.key, text)}
          onReset={() => state.reset(section.key)}
        />
      ))}
    </div>
  );
}

function Sections({ state }: { state: GuidanceState }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<GuidanceFilter>('all');
  const sections = state.phase === 'ready' ? state.sections : EMPTY_SECTIONS;
  const trimmed = query.trim().toLowerCase();
  const visible = useMemo(
    () => sections.filter((section) => sectionMatches(section, trimmed, filter)),
    [sections, trimmed, filter],
  );
  if (state.phase === 'loading') return <p role="status">Loading the guidance…</p>;
  if (state.phase === 'error') {
    return (
      <div className="files-error" role="alert">
        <p>{LOAD_FAILED}</p>
        <button type="button" className="button" onClick={state.retry}>
          Try again
        </button>
      </div>
    );
  }
  const customized = sections.filter((s) => s.customized).length;
  const filters: FilterOption<GuidanceFilter>[] = [
    { id: 'all', label: 'All', count: sections.length },
    { id: 'customized', label: 'Edited', count: customized },
    { id: 'default', label: 'Unchanged', count: sections.length - customized },
  ];
  const filtered = trimmed !== '' || filter !== 'all';
  return (
    <>
      <SettingsFilterBar
        searchLabel="Search guidance"
        searchPlaceholder="Search guidance titles, descriptions or instructions…"
        query={query}
        onQueryChange={setQuery}
        filters={filters}
        activeFilter={filter}
        onFilterChange={setFilter}
        filterGroupLabel="Filter guidance sections"
        summary={
          filtered
            ? `Showing ${visible.length} of ${sections.length} sections`
            : `${customized} of ${sections.length} customized`
        }
      />
      <GuidanceList
        visible={visible}
        state={state}
        onClear={() => {
          setQuery('');
          setFilter('all');
        }}
      />
    </>
  );
}

export function SystemPage({ api, onUnauthorized }: SystemPageProps) {
  const state = useSystemGuidance(api, onUnauthorized);
  return (
    <SettingsPage
      title="Agent guidance"
      description={DESCRIPTION}
      learnMore={<p>{LEARN_MORE}</p>}
      width="list"
    >
      <Sections state={state} />
      <Facts />
    </SettingsPage>
  );
}
