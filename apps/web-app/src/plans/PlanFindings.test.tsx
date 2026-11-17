import { fireEvent, render, screen } from '@testing-library/react';
import type { PlanFindingView, PlanReviewView } from '@magnet/api-contract/plan-view';
import { CONTEXT_LABEL, PlanFindings } from './PlanFindings';

const BASE = '1234567'.padEnd(40, 'a');
const COMMIT = 'abcdef0'.padEnd(40, 'b');

const REVIEW: PlanReviewView = {
  id: 'r1',
  commit_sha: COMMIT,
  base_sha: BASE,
  context: 'Look at the parser',
  status: 'recorded',
  verdict: 'changes_requested',
  summary: 'Two problems',
  created_at: '2026-11-17T09:00:00Z',
  recorded_at: '2026-11-17T09:10:00Z',
};

const FINDING: PlanFindingView = {
  id: 'f1',
  review_id: 'r1',
  severity: 'minor',
  file: 'src/a.ts',
  line: 12,
  text: 'Off by one',
  status: 'open',
  resolution_reason: null,
  fix_task_id: null,
  ack_required: false,
  acked_at: null,
};

describe('PlanFindings', () => {
  it('shows reviews newest first with the short range and the lead context', () => {
    const older = {
      ...REVIEW,
      id: 'r0',
      context: '',
      verdict: 'pass' as const,
      created_at: '2026-11-16T09:00:00Z',
    };
    render(
      <PlanFindings
        reviews={[older, REVIEW]}
        findings={[]}
        busy={false}
        onAcknowledge={jest.fn()}
      />,
    );
    const ranges = screen.getAllByText('1234567..abcdef0');
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toHaveAttribute('title', `${BASE}..${COMMIT}`);
    expect(screen.getAllByText(CONTEXT_LABEL)).toHaveLength(1);
    expect(screen.getByText('Look at the parser')).toBeInTheDocument();
    const statuses = screen.getAllByText(/^Recorded, /).map((el) => el.textContent);
    expect(statuses).toEqual(['Recorded, changes requested', 'Recorded, passed']);
  });

  it('orders findings by severity and acknowledges the one that waits', () => {
    const onAcknowledge = jest.fn();
    const blocking = {
      ...FINDING,
      id: 'f2',
      severity: 'blocking' as const,
      text: 'Data loss',
      ack_required: true,
      resolution_reason: 'Accepted for now',
    };
    render(
      <PlanFindings
        reviews={[]}
        findings={[FINDING, blocking]}
        busy={false}
        onAcknowledge={onAcknowledge}
      />,
    );
    const texts = screen.getAllByText(/^(Off by one|Data loss)$/).map((el) => el.textContent);
    expect(texts).toEqual(['Data loss', 'Off by one']);
    expect(screen.getByText("The lead's reason: Accepted for now")).toBeInTheDocument();
    expect(screen.getAllByText('src/a.ts:12')).toHaveLength(2);
    const buttons = screen.getAllByRole('button', { name: /acknowledge/i });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onAcknowledge).toHaveBeenCalledWith('f2');
  });

  it('disables Acknowledge while busy', () => {
    const waiting = { ...FINDING, ack_required: true };
    render(<PlanFindings reviews={[]} findings={[waiting]} busy onAcknowledge={jest.fn()} />);
    expect(screen.getByRole('button', { name: /acknowledge/i })).toBeDisabled();
  });
});
