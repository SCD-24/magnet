import type { BrainLessonGroup, BrainLessonGroupTotals } from '@magnet/api-contract';
import { useRef, useState } from 'react';
import type { Context } from './brainState';
import { successRate } from './lessonExplorer';

const COUNT = new Intl.NumberFormat('en-US');

function usePauseToggle(group: BrainLessonGroup, paused: boolean, ctx: Context) {
  const { api, brain, page } = ctx;
  const flight = useRef(false);
  const [busy, setBusy] = useState(false);
  const toggle = async (): Promise<void> => {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    let now = paused;
    const call = (): Promise<void> =>
      brain.run(async () => {
        now = (await api.pauseGroup(group)).paused;
      });
    try {
      await page.attempt(call, () => `${group.name} was ${now ? 'paused' : 'resumed'}.`);
    } finally {
      flight.current = false;
      setBusy(false);
    }
  };
  return { busy, toggle: () => void toggle() };
}

function GroupActions({
  group,
  paused,
  ctx,
}: {
  group: BrainLessonGroup;
  paused: boolean;
  ctx: Context;
}) {
  const verb = paused ? 'Resume' : 'Pause';
  const { busy, toggle } = usePauseToggle(group, paused, ctx);
  return (
    <div className="app-actions">
      <button
        type="button"
        className="button button-sm"
        aria-label={`${verb} group ${group.name}`}
        disabled={busy}
        aria-busy={busy}
        onClick={toggle}
      >
        {`${verb} group`}
      </button>
      <button
        type="button"
        className="button button-sm"
        aria-label={`Delete group ${group.name}`}
        disabled={busy}
        onClick={() => ctx.page.setConfirming({ group })}
      >
        Delete group
      </button>
    </div>
  );
}

export function BrainGroupHeader({
  totals,
  totalCount,
  ctx,
}: {
  totals: BrainLessonGroupTotals | null;
  totalCount: number;
  ctx: Context;
}) {
  if (totals === null) {
    return (
      <div className="brain-pane-header">
        <div className="brain-pane-header-text">
          <h2>All lessons</h2>
          <p className="system-description">
            {`${COUNT.format(totalCount)} ${totalCount === 1 ? 'lesson' : 'lessons'} across all tools and programs.`}
          </p>
        </div>
      </div>
    );
  }
  const { group, lesson_count: count, worked, failed, paused } = totals;
  const rate = successRate(worked, failed);
  const kindLabel = group.kind === 'tool' ? 'Tool' : 'Program';
  const statsLine = [
    `${COUNT.format(count)} ${count === 1 ? 'lesson' : 'lessons'}`,
    `${COUNT.format(worked)} worked`,
    `${COUNT.format(failed)} failed`,
    rate === null ? null : `${rate}% success`,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div className="brain-pane-header">
      <div className="brain-pane-header-text">
        <div className="brain-pane-title-row">
          <span className="brain-pill brain-pill-muted">{kindLabel}</span>
          <h2>{group.name}</h2>
          {paused && <span className="system-badge">Paused</span>}
        </div>
        <p className="system-description">{statsLine}</p>
      </div>
      <GroupActions group={group} paused={paused} ctx={ctx} />
    </div>
  );
}
