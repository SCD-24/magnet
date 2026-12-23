import type { BrainStats } from '@magnet/api-contract';
import { formatDuration } from './BrainTotals';
import type { LessonFilter } from './lessonExplorer';

const LIVE_STATES = ['candidate', 'active', 'strong'] as const;
const COUNT = new Intl.NumberFormat('en-US');

interface BrainStatsStripProps {
  stats: BrainStats;
  activeFilter?: LessonFilter;
  onSelectFilter?: (filter: LessonFilter) => void;
}

function StateBreakdown({ stats, activeFilter, onSelectFilter }: BrainStatsStripProps) {
  const { strong, active, candidate } = stats.lessons_by_state;
  const items: ReadonlyArray<{ id: LessonFilter; label: string; count: number }> = [
    { id: 'strong', label: 'Strong', count: strong },
    { id: 'active', label: 'Active', count: active },
    { id: 'candidate', label: 'Candidate', count: candidate },
  ];
  return (
    <div className="brain-kpi-breakdown">
      {items.map((item) =>
        onSelectFilter ? (
          <button
            key={item.id}
            type="button"
            className="brain-kpi-pill"
            data-state={item.id}
            aria-pressed={activeFilter === item.id}
            onClick={() => onSelectFilter(activeFilter === item.id ? 'all' : item.id)}
          >
            {`${item.label} ${COUNT.format(item.count)}`}
          </button>
        ) : (
          <span key={item.id} className="brain-kpi-pill" data-state={item.id}>
            {`${item.label} ${COUNT.format(item.count)}`}
          </span>
        ),
      )}
    </div>
  );
}

function ImpactCard({ stats }: { stats: BrainStats }) {
  const { failures_avoided: avoided, time_saved_ms: saved } = stats;
  if (avoided === undefined && saved === undefined) return null;
  const primary = avoided !== undefined ? COUNT.format(avoided) : formatDuration(saved ?? 0);
  const sub =
    avoided !== undefined && saved !== undefined ? `${formatDuration(saved)} saved` : undefined;
  return (
    <div className="settings-kpi-card brain-stat">
      <dd>
        {primary}
        {sub && <span className="brain-kpi-sub">{sub}</span>}
      </dd>
      <dt>{avoided !== undefined ? 'Failures avoided' : 'Time saved'}</dt>
    </div>
  );
}

export function BrainStatsStrip({ stats, activeFilter, onSelectFilter }: BrainStatsStripProps) {
  const byState = stats.lessons_by_state;
  const live = LIVE_STATES.reduce((sum, state) => sum + byState[state], 0);
  return (
    <dl className="settings-kpi-strip brain-kpi-strip" aria-label="Lesson totals">
      <div className="settings-kpi-card brain-stat brain-stat-live">
        <dd>
          <span className="brain-kpi-value">{COUNT.format(live)}</span>
          <StateBreakdown
            stats={stats}
            activeFilter={activeFilter}
            onSelectFilter={onSelectFilter}
          />
        </dd>
        <dt>Lessons</dt>
      </div>
      <div className="settings-kpi-card brain-stat">
        <dd>{COUNT.format(byState.archived)}</dd>
        <dt>Archived</dt>
      </div>
      <div className="settings-kpi-card brain-stat">
        <dd>{COUNT.format(stats.shadow_would_have_served)}</dd>
        <dt>Would have been served in shadow mode</dt>
      </div>
      <ImpactCard stats={stats} />
    </dl>
  );
}
