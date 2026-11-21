import { useRef, useState } from 'react';
import { DEV_STANDARDS, STANDARD_GROUPS } from '@magnet/api-contract/dev-standards';
import { ApiError, describeApiError, isUnauthorized } from '../api';
import type { PlanDetail, PlansApi } from './plansApi';

/** Shown for a file whose values are all in use. */
export const STANDARDS_APPLIED_TEXT =
  'The standards the agent read from the repository file are in use.';
/** Shown for a file whose values the user kept out. */
export const STANDARDS_REJECTED_TEXT = 'You kept your values for this version of the file.';
/** Shown when the file changed under the hash the user decided on; the plan is read again. */
export const STANDARDS_CHANGED_TEXT = 'The file changed. Look again.';
/** Label of the button that approves the file's values. */
export const USE_FILE_LABEL = "Use the file's values";
/** Label of the button that keeps the user's values. */
export const KEEP_MINE_LABEL = 'Keep mine';

type Repo = NonNullable<NonNullable<PlanDetail['standards']>['repo']>;
type Loosen = Repo['loosens'][number];

/** Props of {@link PlanStandards}. */
export interface PlanStandardsProps {
  api: Pick<PlansApi, 'decideStandards'>;
  plan: Pick<PlanDetail, 'id' | 'standards'>;
  /** Reads the plan again. */
  onReload: () => void;
  onUnauthorized: () => void;
}

/** The group and key of a waiting value, by their catalogue labels; unknown names stay as they are. */
function labelOf(loosen: Loosen): string {
  const group = STANDARD_GROUPS.find((g) => g.id === loosen.group)?.label ?? loosen.group;
  const keys: Record<string, { label: string }> = DEV_STANDARDS[loosen.group];
  const key =
    loosen.key === 'notes'
      ? 'Notes'
      : Object.hasOwn(keys, loosen.key)
        ? (keys[loosen.key]?.label ?? loosen.key)
        : loosen.key;
  return `${group}: ${key}`;
}

interface Outcome {
  message: string | null;
  failed: boolean;
}

/** Sends one decision and reports its outcome; a changed file reads the plan again. Never rejects. */
async function submitDecision(
  props: PlanStandardsProps,
  sha256: string,
  approve: boolean,
  report: (outcome: Outcome) => void,
): Promise<void> {
  try {
    await props.api.decideStandards(props.plan.id, { sha256, approve });
    props.onReload();
  } catch (error) {
    if (isUnauthorized(error)) props.onUnauthorized();
    else if (error instanceof ApiError && error.reason === 'standards_changed') {
      props.onReload();
      report({ message: STANDARDS_CHANGED_TEXT, failed: false });
    } else report({ message: describeApiError(error), failed: true });
  }
}

/** Runs one decision at a time. */
function useDecision(props: PlanStandardsProps) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const running = useRef(false);
  const report = (outcome: Outcome): void => {
    setMessage(outcome.message);
    setFailed(outcome.failed);
  };
  const decide = async (sha256: string, approve: boolean): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    report({ message: null, failed: false });
    await submitDecision(props, sha256, approve, report);
    running.current = false;
    setBusy(false);
  };
  return { busy, message, failed, decide };
}

/** One waiting value: what it is, the user's value and the file's, all as plain text. */
function Row({ loosen }: { loosen: Loosen }) {
  const mine = loosen.user_value === null ? 'not set' : String(loosen.user_value);
  return (
    <li className="plan-standards-row">
      <span className="plan-standards-key">{labelOf(loosen)}</span>
      <span className="plan-text">{`yours: ${mine}`}</span>
      <span className="plan-text">{`the file: ${String(loosen.repo_value)}`}</span>
    </li>
  );
}

/** The sentence that says how many values wait; exactly one value reads in the singular. */
function waitingSentence(count: number): string {
  if (count === 1)
    return 'The standards the agent read from the repository file hold 1 value that waits for you. Until you decide, the agent keeps your values and does not see it.';
  return `The standards the agent read from the repository file hold ${count} values that wait for you. Until you decide, the agent keeps your values and sees none of these.`;
}

/** The values that wait for the user, with the sentence that says so. */
function Waiting({ repo }: { repo: Repo }) {
  return (
    <>
      <p>{waitingSentence(repo.loosens.length)}</p>
      <ul className="plan-standards-list" aria-label="Values that wait">
        {repo.loosens.map((loosen) => (
          <Row key={`${loosen.group}/${loosen.key}`} loosen={loosen} />
        ))}
      </ul>
    </>
  );
}

interface DecisionsProps {
  pending: boolean;
  busy: boolean;
  onDecide: (approve: boolean) => void;
}

/** The decision buttons; keeping the user's values is offered only while values wait. */
function Decisions({ pending, busy, onDecide }: DecisionsProps) {
  return (
    <div className="plan-buttons">
      <button type="button" className="plan-primary" disabled={busy} onClick={() => onDecide(true)}>
        {USE_FILE_LABEL}
      </button>
      {pending && (
        <button
          type="button"
          className="plan-button"
          disabled={busy}
          onClick={() => onDecide(false)}
        >
          {KEEP_MINE_LABEL}
        </button>
      )}
    </div>
  );
}

/**
 * The standards the agent read from the repository file, as far as the user must look at them:
 * nothing without a file, one quiet line when its values are in use or were kept out, and a card
 * with the waiting values and the two decisions when they wait. Every value is rendered as plain
 * text; a decision names the hash shown.
 * @param props - the plans client, the plan, the reload and the callback.
 * @returns the section, or null.
 */
export function PlanStandards(props: PlanStandardsProps) {
  const repo = props.plan.standards?.repo;
  const { busy, message, failed, decide } = useDecision(props);
  if (!repo) return null;
  if (repo.state === 'applied') return <p className="plan-muted">{STANDARDS_APPLIED_TEXT}</p>;
  const pending = repo.state === 'pending';
  return (
    <section className="plan-section plan-standards" aria-label="Repository standards">
      {pending ? <Waiting repo={repo} /> : <p className="plan-muted">{STANDARDS_REJECTED_TEXT}</p>}
      <Decisions
        pending={pending}
        busy={busy}
        onDecide={(approve) => void decide(repo.sha256, approve)}
      />
      <p role={failed ? 'alert' : 'status'} className={failed ? 'plan-error' : 'plan-warning'}>
        {message}
      </p>
    </section>
  );
}
