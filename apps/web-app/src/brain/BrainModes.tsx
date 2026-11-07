import type { BrainMode, BrainStats } from '@magnet/api-contract';
import type { Agent } from '../api';
import type { BrainData, Context } from './brainState';
import { BrainTotals } from './BrainTotals';

const MODE_OPTIONS: ReadonlyArray<{ mode: BrainMode; label: string }> = [
  { mode: 'off', label: 'Off: nothing is recorded or used' },
  { mode: 'shadow', label: 'Shadow: lessons are recorded, not used' },
  { mode: 'on', label: 'On: lessons are recorded and used' },
];

/**
 * Line with the shadow would-have-served count and the lessons by state.
 * @param props - the stats.
 * @returns the line.
 */
export function StatsLine({ stats }: { stats: BrainStats }) {
  const counts = Object.entries(stats.lessons_by_state)
    .map(([state, count]) => `${count} ${state}`)
    .join(', ');
  const served = stats.shadow_would_have_served;
  const noun = served === 1 ? 'lesson' : 'lessons';
  return (
    <p className="system-description">
      In shadow mode, {served} {noun} would have been served. Lessons: {counts}.
    </p>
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

/**
 * The brain mode of the user's default and of each agent; an agent with none follows the default.
 * @param props - the loaded data, the agents and the page context.
 * @returns the section.
 */
export function Modes({ data, agents, ctx }: { data: BrainData; agents: Agent[]; ctx: Context }) {
  const change = useModeChange(ctx);
  return (
    <section aria-labelledby="brain-modes">
      <h2 id="brain-modes" className="agents-page-heading">
        Brain mode
      </h2>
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
    </section>
  );
}
