import { FOLLOW_UP_EVERY_MINUTES } from '@magnet/api-contract/plan';
import type { PlanPrView } from '@magnet/api-contract/plan-view';

/** Heading over the summary: its text comes from the pull request, not from magnet. */
export const PR_SUMMARY_HEADING = 'From the pull request (not from magnet)';
/** Said of everything on the card: the agent reported it, magnet did not check it. */
export const PR_REPORTED_TEXT = 'Reported by the agent';

const PR_STATE_WORDS = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
} as const;

const CI_STATE_WORDS = {
  pending: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  none: 'No checks',
} as const;

/** When `iso` is a time; the browser's own date and time format. */
function Moment({ iso }: { iso: string }) {
  return <time dateTime={iso}>{new Date(iso).toLocaleString()}</time>;
}

/** The follow-up line: running, ended, stopped or none. `now` is the time in milliseconds. */
function followUpLine(followUp: PlanPrView['follow_up'], now: number) {
  if (!followUp) return 'No follow-up';
  const ends = followUp.ends_at;
  if (ends !== null && Date.parse(ends) <= now) return 'Follow-up ended';
  if (!followUp.enabled) return 'Follow-up stopped';
  const every = `Looking again every ${FOLLOW_UP_EVERY_MINUTES} minutes`;
  return ends === null ? every : `${every} until ${new Date(ends).toLocaleDateString()}`;
}

function PrFields({ pr }: { pr: PlanPrView }) {
  return (
    <dl className="plan-fields">
      <div className="plan-field">
        <dt>Pull request</dt>
        <dd>{pr.state ? PR_STATE_WORDS[pr.state] : 'Not reported'}</dd>
      </div>
      <div className="plan-field">
        <dt>Checks</dt>
        <dd>{pr.ci_state ? CI_STATE_WORDS[pr.ci_state] : 'Not reported'}</dd>
      </div>
    </dl>
  );
}

/**
 * What the lead reported of a plan's pull request: its state, its checks, when it last looked,
 * its summary and the follow-up. The pull request link is not here: Shipping renders it. The
 * summary is plain text, never markup, and says it comes from the pull request.
 * @param props - the reported pull request.
 * @returns the section.
 */
export function PlanPr({ pr }: { pr: PlanPrView }) {
  return (
    <section className="plan-section" aria-label="Pull request status">
      <h4>Pull request status</h4>
      <PrFields pr={pr} />
      <p className="plan-label">
        {PR_REPORTED_TEXT}
        {pr.checked_at && (
          <>
            , last looked at <Moment iso={pr.checked_at} />
          </>
        )}
      </p>
      {pr.summary && (
        <>
          <h5 className="plan-label">{PR_SUMMARY_HEADING}</h5>
          <p className="plan-text">{pr.summary}</p>
        </>
      )}
      <p>{followUpLine(pr.follow_up, Date.now())}</p>
    </section>
  );
}
