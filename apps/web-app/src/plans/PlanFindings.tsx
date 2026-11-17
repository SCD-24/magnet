import {
  PLAN_FINDING_SEVERITIES,
  type PlanFindingSeverity,
  type PlanReviewVerdict,
} from '@magnet/api-contract/plan';
import type { PlanFindingView, PlanReviewView } from '@magnet/api-contract/plan-view';

/** The label above the context the lead gave a reviewer. */
export const CONTEXT_LABEL = 'Context the lead gave the reviewer';
/** Characters of a commit id shown in a review range. */
const SHORT_SHA = 7;

const REVIEW_STATUS_WORDS: Record<PlanReviewView['status'], string> = {
  requested: 'Requested',
  running: 'Running',
  recorded: 'Recorded',
  failed: 'Failed',
};

const VERDICT_WORDS: Record<PlanReviewVerdict, string> = {
  pass: 'passed',
  changes_requested: 'changes requested',
};

const SEVERITY_WORDS: Record<PlanFindingSeverity, string> = {
  blocking: 'Blocking',
  major: 'Major',
  minor: 'Minor',
};

const FINDING_STATUS_WORDS: Record<PlanFindingView['status'], string> = {
  open: 'open',
  resolved: 'resolved',
  fix_task: 'fixed by a task',
};

/** Props of {@link PlanFindings}. */
export interface PlanFindingsProps {
  reviews: PlanReviewView[];
  findings: PlanFindingView[];
  /** True while an action runs; the Acknowledge buttons are disabled. */
  busy: boolean;
  onAcknowledge: (findingId: string) => void;
}

/** The commit range of a review as two short commit ids. */
function shortRange(review: PlanReviewView): string {
  return `${review.base_sha.slice(0, SHORT_SHA)}..${review.commit_sha.slice(0, SHORT_SHA)}`;
}

/** One review: range, status, verdict, summary and the lead's context. */
function ReviewItem({ review }: { review: PlanReviewView }) {
  const verdict = review.verdict ? `, ${VERDICT_WORDS[review.verdict]}` : '';
  return (
    <li className="plan-item">
      <p className="plan-item-head">
        <code className="plan-code" title={`${review.base_sha}..${review.commit_sha}`}>
          {shortRange(review)}
        </code>
        <span className="plan-status">{`${REVIEW_STATUS_WORDS[review.status]}${verdict}`}</span>
      </p>
      {review.summary && <p className="plan-text">{review.summary}</p>}
      {review.context !== '' && (
        <div className="plan-context">
          <p className="plan-label">{CONTEXT_LABEL}</p>
          <p className="plan-text">{review.context}</p>
        </div>
      )}
    </li>
  );
}

/** The file and line of a finding, or null without a file. */
function location(finding: PlanFindingView): string | null {
  if (!finding.file) return null;
  return finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
}

/** The lead's reason, the fix task and the acknowledgement state of a finding. */
function FindingFollowUp({ finding }: { finding: PlanFindingView }) {
  return (
    <>
      {finding.resolution_reason && (
        <p className="plan-text">{`The lead's reason: ${finding.resolution_reason}`}</p>
      )}
      {finding.fix_task_id && <p>{`Fix task: ${finding.fix_task_id}`}</p>}
      {finding.acked_at && <p className="plan-muted">Acknowledged</p>}
    </>
  );
}

type FindingProps = { finding: PlanFindingView; position: number } & Pick<
  PlanFindingsProps,
  'busy' | 'onAcknowledge'
>;

/** One finding with its Acknowledge button when it waits for one. */
function FindingItem({ finding, position, busy, onAcknowledge }: FindingProps) {
  const where = location(finding);
  return (
    <li className="plan-item">
      <p className="plan-item-head">
        <span className="plan-badge">{SEVERITY_WORDS[finding.severity]}</span>
        {where && <code className="plan-code">{where}</code>}
        <span className="plan-status">{FINDING_STATUS_WORDS[finding.status]}</span>
      </p>
      <p className="plan-text">{finding.text}</p>
      <FindingFollowUp finding={finding} />
      {finding.ack_required && !finding.acked_at && (
        <button
          type="button"
          className="plan-button"
          disabled={busy}
          onClick={() => onAcknowledge(finding.id)}
        >
          Acknowledge<span className="visually-hidden">{` finding ${position}`}</span>
        </button>
      )}
    </li>
  );
}

/** The findings, most severe first. */
function Findings(props: Omit<PlanFindingsProps, 'reviews'>) {
  const rank = (finding: PlanFindingView) => PLAN_FINDING_SEVERITIES.indexOf(finding.severity);
  const sorted = [...props.findings].sort((a, b) => rank(a) - rank(b));
  return (
    <section className="plan-section" aria-label="Findings">
      <h4>Findings</h4>
      <ul className="plan-items">
        {sorted.map((finding, index) => (
          <FindingItem key={finding.id} finding={finding} position={index + 1} {...props} />
        ))}
      </ul>
    </section>
  );
}

/**
 * The plan's reviews, newest first, then its findings by severity.
 * @param props - the reviews, the findings, whether an action runs and the acknowledge callback.
 * @returns the reviews and findings sections; nothing for an empty list.
 */
export function PlanFindings(props: PlanFindingsProps) {
  const reviews = [...props.reviews].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    <>
      {reviews.length > 0 && (
        <section className="plan-section" aria-label="Reviews">
          <h4>Reviews</h4>
          <ul className="plan-items">
            {reviews.map((review) => (
              <ReviewItem key={review.id} review={review} />
            ))}
          </ul>
        </section>
      )}
      {props.findings.length > 0 && <Findings {...props} />}
    </>
  );
}
