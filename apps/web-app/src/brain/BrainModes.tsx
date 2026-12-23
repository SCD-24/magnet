import { useState } from 'react';
import type { BrainMode, BrainStats } from '@magnet/api-contract';
import type { Agent } from '../api';
import { SettingsFilterBar } from '../settings/SettingsFilterBar';
import { SettingsSection } from '../settings/SettingsPage';
import type { BrainData, Context } from './brainState';
import { BrainTotals } from './BrainTotals';

const AGENT_FILTER_THRESHOLD = 6;

const MODE_OPTIONS: ReadonlyArray<{ mode: BrainMode; label: string }> = [
  { mode: 'off', label: 'Off: nothing is recorded or used' },
  { mode: 'shadow', label: 'Shadow: lessons are recorded, not used' },
  { mode: 'on', label: 'On: lessons are recorded and used' },
];

const LIVE_STATES = ['candidate', 'active', 'strong'] as const;

export function StatsStrip({ stats }: { stats: BrainStats }) {
  const byState = stats.lessons_by_state;
  const live = LIVE_STATES.reduce((sum, state) => sum + byState[state], 0);
  const items: ReadonlyArray<[string, number]> = [
    ['Lessons', live],
    ['Archived', byState.archived],
    ['Would have been served in shadow mode', stats.shadow_would_have_served],
  ];
  return (
    <dl className="brain-stats" aria-label="Lesson totals">
      {items.map(([label, value]) => (
        <div key={label} className="brain-stat">
          <dd>{value}</dd>
          <dt>{label}</dt>
        </div>
      ))}
    </dl>
  );
}

interface ModeSelectProps {
  label: string;
  value: BrainMode;
  onChange: (mode: BrainMode) => void;
}

function ModeSelect({ label, value, onChange }: ModeSelectProps) {
  const id = `brain-mode-${label.replace(/\W+/g, '-')}`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as BrainMode)}>
        {MODE_OPTIONS.map(({ mode, label: text }) => (
          <option key={mode} value={mode}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
}

function useModeChange({ api, brain, page }: Context) {
  return (agentId: string | null, mode: BrainMode): void => {
    const save = (): Promise<unknown> =>
      agentId === null ? api.setMode(mode) : api.setAgentMode(agentId, mode);
    void page.attempt(
      () => brain.run(save),
      () => 'The brain mode was saved.',
    );
  };
}

const isOn = (data: BrainData): boolean =>
  data.defaultMode === 'on' || Object.values(data.modes).includes('on');

function JobOffNotice() {
  return (
    <p className="settings-help" role="status">
      Lessons are turned off on this server, so no lessons are learned yet. Your settings are saved
      and take effect when the server turns lessons on.
    </p>
  );
}

export function Modes({ data, agents, ctx }: { data: BrainData; agents: Agent[]; ctx: Context }) {
  const change = useModeChange(ctx);
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();
  const shownAgents = trimmed
    ? agents.filter((agent) => agent.handle.toLowerCase().includes(trimmed))
    : agents;
  return (
    <SettingsSection title="Brain mode" headingId="brain-modes">
      {data.stats.job_enabled === false && <JobOffNotice />}
      <ModeSelect
        label="Default brain mode"
        value={data.defaultMode}
        onChange={(mode) => change(null, mode)}
      />
      {agents.length >= AGENT_FILTER_THRESHOLD && (
        <SettingsFilterBar
          searchLabel="Search agents"
          searchPlaceholder="Filter agents by handle…"
          query={query}
          onQueryChange={setQuery}
          summary={trimmed ? `Showing ${shownAgents.length} of ${agents.length} agents` : undefined}
        />
      )}
      {shownAgents.map((agent) => (
        <ModeSelect
          key={agent.id}
          label={`Brain mode for ${agent.handle}`}
          value={data.modes[agent.id] ?? data.defaultMode}
          onChange={(mode) => change(agent.id, mode)}
        />
      ))}
      <BrainTotals stats={data.stats} enabled={isOn(data)} />
    </SettingsSection>
  );
}
