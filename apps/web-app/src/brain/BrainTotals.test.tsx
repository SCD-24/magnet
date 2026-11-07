import type { BrainStats } from '@magnet/api-contract';
import { render, screen } from '@testing-library/react';
import { BrainTotals, formatDuration } from './BrainTotals';

const BASE: BrainStats = {
  lessons_by_state: { candidate: 0, active: 0, strong: 0, archived: 0, deleted: 0 },
  shadow_would_have_served: 0,
  recoveries_scored: 0,
  matched_own_recovery: 0,
};
const FULL: BrainStats = {
  ...BASE,
  failures_avoided: 4,
  time_saved_ms: 3_900_000,
  lesson_tasks: 40,
  health: {
    with_lesson_tasks: 40,
    with_lesson_bad: 2,
    without_lesson_tasks: 60,
    without_lesson_bad: 9,
  },
};

describe('formatDuration', () => {
  it.each([
    [0, '0 m'],
    [1, 'under 1 m'],
    [59_999, 'under 1 m'],
    [60_000, '1 m'],
    [45 * 60_000, '45 m'],
    [3_900_000, '1 h 5 m'],
    [7_200_000, '2 h'],
  ])('%i ms reads %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('BrainTotals', () => {
  it('shows the totals and the health comparison in plain words', () => {
    render(<BrainTotals stats={FULL} enabled />);
    expect(screen.getByText('Failures avoided: 4')).toBeVisible();
    expect(screen.getByText('Time saved: 1 h 5 m')).toBeVisible();
    expect(screen.getByText('Tasks with a lesson: 2 of 40 (5%) went badly.')).toBeVisible();
    expect(screen.getByText('Tasks without a lesson: 9 of 60 (15%) went badly.')).toBeVisible();
  });

  it('shows nothing when the mode is not on or the fields are absent', () => {
    const { container, rerender } = render(<BrainTotals stats={FULL} enabled={false} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<BrainTotals stats={BASE} enabled />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows zero values when the fields exist', () => {
    const stats = {
      ...BASE,
      failures_avoided: 0,
      time_saved_ms: 0,
      health: {
        with_lesson_tasks: 0,
        with_lesson_bad: 0,
        without_lesson_tasks: 0,
        without_lesson_bad: 0,
      },
    };
    render(<BrainTotals stats={stats} enabled />);
    expect(screen.getByText('Failures avoided: 0')).toBeVisible();
    expect(screen.getByText('Time saved: 0 m')).toBeVisible();
    expect(screen.getByText('No tasks to compare yet.')).toBeVisible();
  });

  it('says none yet for a side with no tasks', () => {
    const health = {
      with_lesson_tasks: 0,
      with_lesson_bad: 0,
      without_lesson_tasks: 5,
      without_lesson_bad: 0,
    };
    render(<BrainTotals stats={{ ...BASE, health }} enabled />);
    expect(screen.getByText('Tasks with a lesson: no tasks yet.')).toBeVisible();
    expect(screen.getByText('Tasks without a lesson: 0 of 5 (0%) went badly.')).toBeVisible();
  });
});
