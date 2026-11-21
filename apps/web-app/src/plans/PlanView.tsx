import { httpsUrl } from '@magnet/api-contract/plan-view';
import { PLAN_RISK_FLAGS, type PlanShipMode } from '@magnet/api-contract/plan';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { needsText } from './planSignals';
import type { PlanDetail, PlanRiskFlag, PlansApi } from './plansApi';
import { PlanChecks } from './PlanChecks';
import { PlanFindings } from './PlanFindings';
import { PlanGate } from './PlanGate';
import { PlanPr } from './PlanPr';
import { PlanRecord } from './PlanRecord';
import { PlanStandards } from './PlanStandards';
import { PlanTasks } from './PlanTasks';
import { usePlan } from './usePlans';

/** Shown under the shipping of a plan the agent reported as shipped. */
export const SHIPPED_TEXT = 'Shipped as reported by the agent.';
/** Shown on a plan parts of which were written from content outside the conversation. */
export const TAINTED_TEXT = 'Parts of this plan were written from outside content.';

const RISK_WORDS: Record<PlanRiskFlag, string> = {
  deletes_data: 'deletes data',
  changes_public_contract: 'changes a public contract',
  changes_stored_format: 'changes a stored format',
};

const SHIP_WORDS: Record<PlanShipMode, string> = {
  pr: 'pull request',
  'push-only': 'push only',
  local: 'local commits only',
};

const TEXT_FIELDS = [
  ['request', 'Request'],
  ['goal', 'Goal'],
  ['out_of_scope', 'Out of scope'],
  ['assumptions', 'Assumptions'],
  ['impact', 'Impact'],
] as const;

/** Props of {@link PlanView}. */
export interface PlanViewProps {
  api: PlansApi;
  planId: string;
  /** Live stream; the plan is read again on a plan event of its agent. */
  stream?: StreamFactory;
  onUnauthorized: () => void;
  /** Starts the step-up redirect, for switching the gate off. */
  stepUp?: (state: StepUpState) => Promise<void>;
}

type PlanState = ReturnType<typeof usePlan>;

/** One labelled value; nothing when the value is null or empty. */
function Field({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="plan-field">
      <dt>{label}</dt>
      <dd className="plan-text">{value}</dd>
    </div>
  );
}

/** The request, goal, out of scope, assumptions and impact as labelled plain text. */
function PlanText({ plan }: { plan: PlanDetail }) {
  return (
    <dl className="plan-fields">
      {TEXT_FIELDS.map(([key, label]) => (
        <Field key={key} label={label} value={plan[key]} />
      ))}
    </dl>
  );
}

/** One risk flag in words with its 'Does not apply' button. */
function RiskFlag({ flag, view }: { flag: PlanRiskFlag; view: PlanState }) {
  return (
    <li className="plan-flag">
      <span>{`This plan ${RISK_WORDS[flag]}.`}</span>
      <button
        type="button"
        className="plan-button"
        aria-label={`Does not apply: ${RISK_WORDS[flag]}`}
        disabled={view.busy}
        onClick={() => void view.clearRisk(flag)}
      >
        Does not apply
      </button>
    </li>
  );
}

/** The approval box: the risk flags in words and the 'Approve plan' button. */
function ApprovalBox({ plan, view }: { plan: PlanDetail; view: PlanState }) {
  const flags = PLAN_RISK_FLAGS.filter((flag) => plan.risk[flag]);
  return (
    <section className="plan-needs" aria-label="Your approval">
      <p>{`This plan ${needsText('approval')}.`}</p>
      {flags.length > 0 && (
        <ul className="plan-flags">
          {flags.map((flag) => (
            <RiskFlag key={flag} flag={flag} view={view} />
          ))}
        </ul>
      )}
      <button
        type="button"
        className="plan-primary"
        disabled={view.busy}
        onClick={() => void view.approve()}
      >
        Approve plan
      </button>
    </section>
  );
}

/** The answer box: the stored question and where to answer it. */
function AnswerBox({ question }: { question: string | null }) {
  return (
    <section className="plan-needs" aria-label="Your answer">
      <p>{`This plan ${needsText('answer')}.`}</p>
      {question && <p className="plan-text">{question}</p>}
      <p>Answer in the conversation.</p>
    </section>
  );
}

/** What the plan waits for from the user; acknowledgements are asked in the findings. */
function NeedsBox({ plan, view }: { plan: PlanDetail; view: PlanState }) {
  if (plan.needs === 'approval') return <ApprovalBox plan={plan} view={view} />;
  if (plan.needs === 'answer') return <AnswerBox question={plan.question} />;
  return null;
}

/** The pull request link; the caller passes only a URL httpsUrl accepted. */
function PullRequestLink({ url, number }: { url: string; number: number | null }) {
  return (
    <p>
      <a href={url} target="_blank" rel="noopener noreferrer nofollow">
        {number === null ? 'Pull request' : `Pull request #${number}`}
        <span className="visually-hidden"> (opens in a new tab)</span>
      </a>
    </p>
  );
}

/** Ship mode, branch, pushed commit and the pull request link when its URL is https. */
function Shipping({ plan }: { plan: PlanDetail }) {
  const link = httpsUrl(plan.pr_url);
  const shipped = plan.status === 'shipped';
  if (!plan.ship_mode && !plan.branch && !plan.pushed_sha && !link && !shipped) return null;
  return (
    <section className="plan-section" aria-label="Shipping">
      <h4>Shipping</h4>
      <dl className="plan-fields">
        <Field label="Ship mode" value={plan.ship_mode && SHIP_WORDS[plan.ship_mode]} />
        <Field label="Branch" value={plan.branch} />
        <Field label="Pushed commit" value={plan.pushed_sha} />
      </dl>
      {link && <PullRequestLink url={link} number={plan.pr_number} />}
      {shipped && <p>{SHIPPED_TEXT}</p>}
    </section>
  );
}

/** The checks card, when the plan has check setup, and the gate, when it has a gate or settings. */
function ShipCards({
  config,
  plan,
  view,
}: {
  config: PlanViewProps;
  plan: PlanDetail;
  view: PlanState;
}) {
  const { api, planId, onUnauthorized, stepUp } = config;
  const setup = plan.check_setup;
  const gated = plan.gate || plan.dev_gate;
  return (
    <>
      {setup && (
        <PlanChecks {...{ api, planId, onUnauthorized }} checks={setup} onChecks={view.setChecks} />
      )}
      {gated && (
        <PlanGate {...{ api, plan, onUnauthorized }} onReload={view.reload} stepUp={stepUp} />
      )}
      <PlanStandards {...{ api, plan, onUnauthorized }} onReload={view.reload} />
    </>
  );
}

/** The shown plan: its text, the needs box, shipping, the checks card, the gate, tasks, findings and record. */
function PlanBody(props: { plan: PlanDetail; view: PlanState; viewProps: PlanViewProps }) {
  const { plan, view, viewProps } = props;
  return (
    <>
      <h3 className="plan-title">{plan.repo_label}</h3>
      {plan.tainted && <p className="plan-note">{TAINTED_TEXT}</p>}
      <NeedsBox plan={plan} view={view} />
      <PlanText plan={plan} />
      <Shipping plan={plan} />
      {plan.pr && <PlanPr pr={plan.pr} />}
      <ShipCards config={viewProps} plan={plan} view={view} />
      <PlanTasks tasks={plan.tasks} checks={plan.checks} />
      <PlanFindings
        reviews={plan.reviews}
        findings={plan.findings}
        busy={view.busy}
        onAcknowledge={(findingId) => void view.acknowledge(findingId)}
      />
      <PlanRecord notes={plan.notes} map={plan.map} usage={plan.usage} />
    </>
  );
}

/**
 * One plan, read through usePlan, with the user's actions on it. Every plan text is rendered as
 * plain text; the only link is the pull request, and only when httpsUrl accepts its URL.
 * @param props - the plans client, the plan id, the stream and the callback.
 * @returns the plan view.
 */
export function PlanView(props: PlanViewProps) {
  const view = usePlan(props);
  const { plan } = view;
  return (
    <article className="plan-view" aria-label="Plan">
      {view.error && (
        <p role="alert" className="plan-error">
          {view.error}
        </p>
      )}
      {plan && <PlanBody plan={plan} view={view} viewProps={props} />}
    </article>
  );
}
