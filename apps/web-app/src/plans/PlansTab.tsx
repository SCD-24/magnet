import type { PlanStatus } from '@magnet/api-contract/plan';
import type { Agent } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { needsText } from './planSignals';
import type { PlanListItem, PlansApi } from './plansApi';
import { PlanView } from './PlanView';

export const STALLED_TEXT = 'stalled: no task is running and nothing is scheduled';

const STATUS_WORDS: Record<PlanStatus, string> = {
  open: 'In progress',
  paused: 'Paused',
  needs_user: 'Waits for you',
  ready_to_ship: 'Ready to ship',
  shipped: 'Shipped',
  abandoned: 'Abandoned',
};

export interface PlansTabProps {
  api: PlansApi;
  agent: Agent;
  plans: PlanListItem[];
  stream?: StreamFactory;
  onUnauthorized: () => void;
  stepUp?: (state: StepUpState) => Promise<void>;
  onOpenThread: (threadId: string) => void;
}

function signalText(plan: PlanListItem): string | null {
  if (plan.needs) return needsText(plan.needs);
  return plan.stalled === true ? STALLED_TEXT : null;
}

function openedPlan(plans: PlanListItem[]): PlanListItem | null {
  const waiting = plans.find((plan) => plan.needs !== null);
  if (waiting) return waiting;
  return plans.reduce<PlanListItem | null>(
    (newest, plan) => (!newest || plan.updated_at > newest.updated_at ? plan : newest),
    null,
  );
}

function PlanRow(props: { plan: PlanListItem; onOpenThread: (threadId: string) => void }) {
  const { plan, onOpenThread } = props;
  const signal = signalText(plan);
  const thread = plan.thread_ids[0];
  return (
    <li className="plan-row">
      <span className="plan-repo">{plan.repo_label}</span>
      <span className="plan-status">{STATUS_WORDS[plan.status]}</span>
      <span>{`${plan.tasks_done} of ${plan.tasks_total} tasks done`}</span>
      {signal && <span className="plan-signal">{signal}</span>}
      {thread && (
        <button type="button" className="plan-button" onClick={() => onOpenThread(thread)}>
          Open conversation<span className="visually-hidden">{` for ${plan.repo_label}`}</span>
        </button>
      )}
    </li>
  );
}

function PlanList(props: { plans: PlanListItem[]; onOpenThread: (threadId: string) => void }) {
  if (props.plans.length === 0) return <p className="plan-muted">No plans yet.</p>;
  return (
    <ul className="plan-list">
      {props.plans.map((plan) => (
        <PlanRow key={plan.id} plan={plan} onOpenThread={props.onOpenThread} />
      ))}
    </ul>
  );
}

export function PlansTab(props: PlansTabProps) {
  const { api, agent, plans, stream, onUnauthorized, stepUp, onOpenThread } = props;
  const opened = openedPlan(plans);
  return (
    <section className="plan-tab" aria-label={`Plans of ${agent.handle}`}>
      <h2 className="plan-heading">Plans</h2>
      <PlanList plans={plans} onOpenThread={onOpenThread} />
      {opened && (
        <PlanView
          key={opened.id}
          api={api}
          planId={opened.id}
          stream={stream}
          onUnauthorized={onUnauthorized}
          stepUp={stepUp}
        />
      )}
    </section>
  );
}
