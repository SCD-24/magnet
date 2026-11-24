import type { BrainMode, BrainStats } from '@magnet/api-contract';
import type { Agent } from '../api';
import { SettingsSection } from '../settings/SettingsPage';
import type { BrainData, Context } from './brainState';
import { BrainTotals } from './BrainTotals';

const MODE_OPTIONS: ReadonlyArray<{ mode: BrainMode; label: string }> = [
  { mode: 'off', label: 'Off: nothing is recorded or used' },
  { mode: 'shadow', label: 'Shadow: lessons are recorded, not used' },
  { mode: 'on', label: 'On: lessons are recorded and used' },
];

/** Lesson states that count as lessons in use. */
const LIVE_STATES = ['candidate', 'active', 'strong'] as const;

/**
 * Compact three-number strip: lessons in use, archived lessons, and the lessons that would have
 * been served in shadow mode.
 * @param props - the stats.
 * @returns the strip.
 */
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

/** Saves a mode for one agent, or the default when `agentId` is null. */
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

/** Whether the default or any agent has the brain on. */
const isOn = (data: BrainData): boolean =>
  data.defaultMode === 'on' || Object.values(data.modes).includes('on');

/** @returns the notice shown when the server has the lesson job turned off. */
function JobOffNotice() {
  return (
    <p className="settings-help" role="status">
      Lessons are turned off on this server, so no lessons are learned yet. Your settings are saved
      and take effect when the server turns lessons on.
    </p>
  );
}

/**
 * The brain mode of the user's default and of each agent; an agent with none follows the default.
 * @param props - the loaded data, the agents and the page context.
 * @returns the section.
 */
export function Modes({ data, agents, ctx }: { data: BrainData; agents: Agent[]; ctx: Context }) {
  const change = useModeChange(ctx);
  return (
    <SettingsSection title="Brain mode" headingId="brain-modes">
      {data.stats.job_enabled === false && <JobOffNotice />}
      <ModeSelect
        label="Default brain mode"
        value={data.defaultMode}
        onChange={(mode) => change(null, mode)}
      />
      {agents.map((agent) => (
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
